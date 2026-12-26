use crate::api::protocol_v1::{FloatSpecial, ValueEnvelopeV2};
use crate::api::schema::compute_stable_schema_hash;
use crate::drivers::cancel::{
    compute_mysql_backend_fingerprint, verify_mysql_kill_target, CancelResult,
    MysqlObservedProcess, MysqlProcessTarget,
};
use crate::drivers::error::{redact_connection_error, DriverError};
use crate::drivers::{
    BackendIdentity, ColumnMeta, ConnectionGeneration, ConnectionLease, DriverCapabilities,
    DriverConnectionConfig, DriverFuture, EngineKind, PingInfo, QueryLease, RivetDriver,
    SchemaSnapshot, TableMeta,
};
use crate::security::sql_guard::{
    DefaultSqlGuard, SqlDialect, SqlExecutionMode, SqlGuard, SqlGuardRequest,
};
use bigdecimal::BigDecimal;
use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use futures_util::TryStreamExt;
use sqlx::mysql::{MySql, MySqlConnection, MySqlPoolOptions, MySqlRow};
use sqlx::pool::PoolConnection;
use sqlx::{Column, Connection as SqlxConnection, MySqlPool, Row, TypeInfo, ValueRef};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use uuid::Uuid;

struct MysqlPoolPair {
    generation: u64,
    query_pool: MySqlPool,
    /// Dedicated control pool reserved strictly for verified `KILL QUERY` inspection/signaling.
    control_pool: MySqlPool,
}

/// Dedicated physical MySQL query session pinning ONE `PoolConnection<MySql>`
/// to its verified `CONNECTION_ID()` and server fingerprint for the full lifetime of a query.
/// Guarantees `KILL QUERY` targets the exact physical connection executing `sql`,
/// and detaches & closes dirty connections if session reset fails.
pub struct MysqlQuerySession {
    conn: PoolConnection<MySql>,
    query_lease: QueryLease,
    cancel_target: MysqlProcessTarget,
}

impl MysqlQuerySession {
    pub fn query_lease(&self) -> &QueryLease {
        &self.query_lease
    }

    pub fn cancel_target(&self) -> &MysqlProcessTarget {
        &self.cancel_target
    }

    pub async fn execute_readonly_stream<F>(
        mut self,
        sql: &str,
        mut on_row: F,
    ) -> Result<Vec<String>, DriverError>
    where
        F: FnMut(&[String], Vec<ValueEnvelopeV2>) -> Result<(), DriverError>,
    {
        DefaultSqlGuard
            .analyze(SqlGuardRequest {
                dialect: SqlDialect::Mysql,
                sql,
                mode: SqlExecutionMode::ReadOnly,
                allow_multi_statement: false,
            })
            .map_err(|e| DriverError::InvalidRequest(e.to_string()))?;

        // MySQL 8.x rejects `START TRANSACTION READ ONLY` in binary prepared statement protocol
        // with error 1295 (HY000); execute via unprepared text protocol (`Executor::execute(&str)`).
        sqlx::Executor::execute(&mut *self.conn, "START TRANSACTION READ ONLY")
            .await
            .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

        let mut columns: Vec<String> = Vec::new();
        let query_res: Result<(), DriverError> = async {
            let mut stream = sqlx::query(sql).fetch(&mut *self.conn);
            while let Some(row) = stream
                .try_next()
                .await
                .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?
            {
                if columns.is_empty() {
                    columns = row.columns().iter().map(|c| c.name().to_string()).collect();
                }
                let mut cells = Vec::with_capacity(row.len());
                for idx in 0..row.len() {
                    cells.push(mysql_row_value_to_envelope_v2(&row, idx)?);
                }
                on_row(&columns, cells)?;
            }
            Ok(())
        }
        .await;

        let reset_res = Self::reset_or_close_dirty(self.conn).await;
        query_res?;
        reset_res?;
        Ok(columns)
    }

    async fn reset_or_close_dirty(mut conn: PoolConnection<MySql>) -> Result<(), DriverError> {
        if let Err(err) = reset_mysql_session_after_query(&mut conn).await {
            let raw = conn.detach();
            let _ = raw.close().await;
            return Err(DriverError::Internal(format!(
                "MySQL session reset failed; physical connection detached and closed: {err}"
            )));
        }
        Ok(())
    }
}

/// MySQL driver backed privately by `sqlx::MySqlPool` + Tokio + `rustls`.
/// Upper layers interact exclusively via object-safe `RivetDriver` and `ValueEnvelopeV2`.
#[derive(Default)]
pub struct MysqlDriver {
    pools: Mutex<HashMap<String, MysqlPoolPair>>,
}

impl MysqlDriver {
    pub fn new() -> Self {
        Self::default()
    }

    fn resolve_pools(
        &self,
        lease: &ConnectionLease,
    ) -> Result<(MySqlPool, MySqlPool), DriverError> {
        let map = self.pools.lock().unwrap();
        let pair = map
            .get(&lease.conn_id)
            .ok_or_else(|| DriverError::ConnectionClosed(lease.conn_id.clone()))?;
        if pair.generation != lease.generation.0 {
            return Err(DriverError::StaleGeneration {
                expected: pair.generation,
                actual: lease.generation.0,
            });
        }
        Ok((pair.query_pool.clone(), pair.control_pool.clone()))
    }

    pub fn query_pool(&self, conn_id: &str) -> Option<MySqlPool> {
        self.pools
            .lock()
            .unwrap()
            .get(conn_id)
            .map(|p| p.query_pool.clone())
    }

    pub fn has_separate_control_pool(&self, conn_id: &str) -> bool {
        self.pools.lock().unwrap().contains_key(conn_id)
    }

    /// Synchronizes this driver's pool generation with `ConnectionRegistry` as single source of truth.
    pub fn sync_generation(&self, conn_id: &str, generation: u64) {
        if let Some(pair) = self.pools.lock().unwrap().get_mut(conn_id) {
            pair.generation = generation;
        }
    }

    pub fn validate_lease(&self, lease: &ConnectionLease) -> Result<(), DriverError> {
        let _ = self.resolve_pools(lease)?;
        Ok(())
    }

    /// Acquires ONE pinned physical `PoolConnection<MySql>` and captures its exact
    /// `CONNECTION_ID()`, database, user, and `@@server_uuid` on that same connection.
    pub async fn begin_query_session(
        &self,
        lease: &ConnectionLease,
        task_id: &str,
    ) -> Result<MysqlQuerySession, DriverError> {
        let (query_pool, _) = self.resolve_pools(lease)?;
        let mut conn = query_pool
            .acquire()
            .await
            .map_err(|e| DriverError::ConnectionFailed(redact_connection_error(&e.to_string())))?;

        let row = sqlx::query(
            "SELECT CONNECTION_ID() AS pid,
                    COALESCE(DATABASE(), '') AS db,
                    SUBSTRING_INDEX(CURRENT_USER(), '@', 1) AS usr,
                    COALESCE(@@server_uuid, @@hostname) AS srv_id",
        )
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| DriverError::ConnectionFailed(redact_connection_error(&e.to_string())))?;

        let pid: u64 = row
            .try_get("pid")
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let database: String = row
            .try_get("db")
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let username: String = row
            .try_get("usr")
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let srv_id: String = row
            .try_get("srv_id")
            .map_err(|e| DriverError::Internal(e.to_string()))?;

        let fingerprint = compute_mysql_backend_fingerprint(&database, &username, &srv_id);
        let backend = BackendIdentity {
            server_instance: srv_id,
            process_id: Some(pid),
            fingerprint: fingerprint.clone(),
        };

        let query_lease = QueryLease {
            connection: lease.clone(),
            task_id: task_id.to_string(),
            backend: Some(backend),
        };
        let cancel_target = MysqlProcessTarget {
            task_id: task_id.to_string(),
            processlist_id: pid,
            database,
            username,
            fingerprint,
        };
        Ok(MysqlQuerySession {
            conn,
            query_lease,
            cancel_target,
        })
    }

    /// Dual-layer read-only query execution for MySQL on a single pinned physical session:
    /// 1. Enforces fail-closed `DefaultSqlGuard` (MySQL dialect, ReadOnly, single-statement).
    /// 2. Streams rows inside `START TRANSACTION READ ONLY` and resets or detaches/closes
    ///    dirty connection on failure.
    pub async fn execute_readonly_query(
        &self,
        lease: &ConnectionLease,
        sql: &str,
    ) -> Result<(Vec<String>, Vec<Vec<ValueEnvelopeV2>>), DriverError> {
        let session = self
            .begin_query_session(lease, &Uuid::new_v4().to_string())
            .await?;
        let mut rows = Vec::new();
        let columns = session
            .execute_readonly_stream(sql, |_cols, cells| {
                rows.push(cells);
                Ok(())
            })
            .await?;
        Ok((columns, rows))
    }

    /// Captures MySQL session identity (`CONNECTION_ID()`, `DATABASE()`, `CURRENT_USER()`, `@@server_uuid`).
    /// For cancellable execution, prefer `begin_query_session`.
    pub async fn inspect_query_lease(
        &self,
        lease: &ConnectionLease,
        task_id: &str,
    ) -> Result<(QueryLease, MysqlProcessTarget), DriverError> {
        let session = self.begin_query_session(lease, task_id).await?;
        Ok((session.query_lease, session.cancel_target))
    }

    /// Executes verified `KILL QUERY <processlist_id>` exclusively on `control_pool`.
    /// Distinguishes `CancelStatus::Signaled` from `CancelStatus::ConfirmedTerminated`.
    pub async fn kill_query_backend(
        &self,
        lease: &ConnectionLease,
        target: &MysqlProcessTarget,
    ) -> Result<CancelResult, DriverError> {
        let (_, control_pool) = self.resolve_pools(lease)?;
        if target.processlist_id == 0 {
            return Err(DriverError::CancelSignalFailed(
                "invalid MySQL processlist ID (must be > 0)".into(),
            ));
        }

        let meta_row = sqlx::query(
            "SELECT SUBSTRING_INDEX(CURRENT_USER(), '@', 1) AS usr,
                    COALESCE(@@server_uuid, @@hostname) AS srv_id",
        )
        .fetch_one(&control_pool)
        .await
        .map_err(|e| DriverError::CancelSignalFailed(redact_connection_error(&e.to_string())))?;
        let caller_user: String = meta_row
            .try_get("usr")
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let srv_id: String = meta_row
            .try_get("srv_id")
            .map_err(|e| DriverError::Internal(e.to_string()))?;

        let proc_row = sqlx::query(
            "SELECT ID, USER, DB, COMMAND
             FROM information_schema.processlist
             WHERE ID = ?",
        )
        .bind(target.processlist_id)
        .fetch_optional(&control_pool)
        .await
        .map_err(|e| DriverError::CancelSignalFailed(redact_connection_error(&e.to_string())))?;

        let observed = match proc_row {
            Some(row) => {
                let id: u64 = row
                    .try_get("ID")
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let user: String = row
                    .try_get("USER")
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let db: Option<String> = row.try_get("DB").ok();
                let command: String = row
                    .try_get("COMMAND")
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let fp =
                    compute_mysql_backend_fingerprint(db.as_deref().unwrap_or(""), &user, &srv_id);
                Some(MysqlObservedProcess {
                    id,
                    can_kill: user == caller_user,
                    user,
                    database: db,
                    command,
                    fingerprint: fp,
                })
            }
            None => None,
        };

        let should_kill = verify_mysql_kill_target(target, observed.as_ref(), &caller_user)?;
        if !should_kill {
            return Ok(CancelResult::already_terminal(
                &target.task_id,
                Some("MySQL processlist entry no longer active".into()),
            ));
        }

        // Safe fixed control command using verified u64 processlist_id via unprepared text protocol
        let kill_sql = format!("KILL QUERY {}", target.processlist_id);
        sqlx::Executor::execute(&control_pool, kill_sql.as_str())
            .await
            .map_err(|e| {
                DriverError::CancelSignalFailed(redact_connection_error(&e.to_string()))
            })?;

        Ok(CancelResult::signaled(
            &target.task_id,
            Some(format!("KILL QUERY {} signaled", target.processlist_id)),
        ))
    }

    /// Polls `information_schema.processlist` until the target session stops executing a query.
    pub async fn confirm_query_terminated(
        &self,
        lease: &ConnectionLease,
        target: &MysqlProcessTarget,
        timeout: Duration,
    ) -> Result<CancelResult, DriverError> {
        let (_, control_pool) = self.resolve_pools(lease)?;
        let deadline = Instant::now() + timeout;

        loop {
            let cmd: Option<String> = sqlx::query_scalar(
                "SELECT COMMAND FROM information_schema.processlist WHERE ID = ?",
            )
            .bind(target.processlist_id)
            .fetch_optional(&control_pool)
            .await
            .map_err(|e| {
                DriverError::CancelSignalFailed(redact_connection_error(&e.to_string()))
            })?;

            match cmd {
                None => {
                    return Ok(CancelResult::confirmed_terminated(
                        &target.task_id,
                        Some("MySQL session exited".into()),
                    ));
                }
                Some(ref c) if !c.eq_ignore_ascii_case("Query") => {
                    return Ok(CancelResult::confirmed_terminated(
                        &target.task_id,
                        Some(format!("MySQL session transitioned to '{c}'")),
                    ));
                }
                _ => {
                    if Instant::now() >= deadline {
                        return Ok(CancelResult::signaled(
                            &target.task_id,
                            Some("KILL QUERY issued; termination confirmation pending".into()),
                        ));
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }
        }
    }
}

/// Rolls back any open transaction and restores clean session defaults so cancelled
/// MySQL connections are never returned to `query_pool` with a dirty transaction.
pub async fn reset_mysql_session_after_query(
    conn: &mut MySqlConnection,
) -> Result<(), DriverError> {
    sqlx::Executor::execute(&mut *conn, "ROLLBACK")
        .await
        .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;
    sqlx::Executor::execute(&mut *conn, "SET autocommit = 1")
        .await
        .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;
    Ok(())
}

impl RivetDriver for MysqlDriver {
    fn kind(&self) -> EngineKind {
        EngineKind::Mysql
    }

    fn capabilities(&self) -> DriverCapabilities {
        DriverCapabilities {
            transactions: true,
            read_only_session: true,
            keyset_paging: true,
            server_cancel: true,
            explain_json: true,
            savepoints: true,
            decimal_text: true,
            unsigned_integer: true,
        }
    }

    fn connect(&self, cfg: DriverConnectionConfig) -> DriverFuture<'_, ConnectionLease> {
        Box::pin(async move {
            let uri = cfg.ephemeral_uri.clone().ok_or_else(|| {
                DriverError::InvalidRequest(
                    "MySQL connect requires resolved credentials (ephemeral_uri)".into(),
                )
            })?;

            let query_pool = MySqlPoolOptions::new()
                .max_connections(4)
                .acquire_timeout(Duration::from_secs(8))
                .connect(&uri)
                .await
                .map_err(|e| {
                    DriverError::ConnectionFailed(redact_connection_error(&e.to_string()))
                })?;

            let control_pool = MySqlPoolOptions::new()
                .max_connections(1)
                .acquire_timeout(Duration::from_secs(8))
                .connect(&uri)
                .await
                .map_err(|e| {
                    DriverError::ConnectionFailed(redact_connection_error(&e.to_string()))
                })?;

            let next_gen = {
                let mut map = self.pools.lock().unwrap();
                let next_gen = map
                    .get(&cfg.conn_id)
                    .map(|existing| existing.generation + 1)
                    .unwrap_or(1);
                map.insert(
                    cfg.conn_id.clone(),
                    MysqlPoolPair {
                        generation: next_gen,
                        query_pool,
                        control_pool,
                    },
                );
                next_gen
            };

            Ok(ConnectionLease {
                conn_id: cfg.conn_id,
                generation: ConnectionGeneration(next_gen),
            })
        })
    }

    fn ping(&self, lease: ConnectionLease) -> DriverFuture<'_, PingInfo> {
        Box::pin(async move {
            let (pool, _) = self.resolve_pools(&lease)?;
            let t0 = Instant::now();
            let version: String = sqlx::query_scalar("SELECT VERSION()")
                .fetch_one(&pool)
                .await
                .map_err(|e| {
                    DriverError::ConnectionFailed(redact_connection_error(&e.to_string()))
                })?;
            Ok(PingInfo {
                latency_ms: t0.elapsed().as_millis() as u64,
                server_version: format!("MySQL {version}"),
            })
        })
    }

    fn schema_snapshot(&self, lease: ConnectionLease) -> DriverFuture<'_, SchemaSnapshot> {
        Box::pin(async move {
            let (pool, _) = self.resolve_pools(&lease)?;

            let pk_rows = sqlx::query(
                "SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME
                 FROM information_schema.KEY_COLUMN_USAGE
                 WHERE CONSTRAINT_NAME = 'PRIMARY'
                   AND TABLE_SCHEMA = DATABASE()",
            )
            .fetch_all(&pool)
            .await
            .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

            let mut pk_set: HashSet<(String, String, String)> = HashSet::new();
            for row in pk_rows {
                let s: String = row
                    .try_get(0)
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let t: String = row
                    .try_get(1)
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let c: String = row
                    .try_get(2)
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                pk_set.insert((s, t, c));
            }

            let col_rows = sqlx::query(
                "SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, (IS_NULLABLE = 'YES') AS nullable
                 FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE()
                 ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION",
            )
            .fetch_all(&pool)
            .await
            .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

            let mut grouped: BTreeMap<(String, String), Vec<ColumnMeta>> = BTreeMap::new();
            for row in col_rows {
                let schema: String = row
                    .try_get(0)
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let table: String = row
                    .try_get(1)
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let col_name: String = row
                    .try_get(2)
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let data_type: String = row
                    .try_get(3)
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let nullable: bool = row.try_get::<i64, _>(4).map(|n| n != 0).unwrap_or(true);
                let is_primary_key =
                    pk_set.contains(&(schema.clone(), table.clone(), col_name.clone()));

                grouped
                    .entry((schema, table))
                    .or_default()
                    .push(ColumnMeta {
                        name: col_name,
                        data_type,
                        nullable,
                        is_primary_key,
                    });
            }

            let tables: Vec<TableMeta> = grouped
                .into_iter()
                .map(|((schema, name), columns)| TableMeta {
                    schema: Some(schema),
                    name,
                    columns,
                    foreign_keys: vec![],
                    row_count_estimate: None,
                })
                .collect();

            let schema_hash = compute_stable_schema_hash(EngineKind::Mysql, &tables);
            Ok(SchemaSnapshot {
                conn_id: lease.conn_id,
                generation: lease.generation.0,
                schema_hash,
                tables,
            })
        })
    }

    fn disconnect(&self, lease: ConnectionLease) -> DriverFuture<'_, ()> {
        Box::pin(async move {
            let pair = {
                let mut map = self.pools.lock().unwrap();
                match map.get(&lease.conn_id) {
                    Some(p) if p.generation != lease.generation.0 => {
                        return Err(DriverError::StaleGeneration {
                            expected: p.generation,
                            actual: lease.generation.0,
                        });
                    }
                    Some(_) => map.remove(&lease.conn_id),
                    None => None,
                }
            };
            if let Some(p) = pair {
                p.query_pool.close().await;
                p.control_pool.close().await;
            }
            Ok(())
        })
    }
}

/// Lossless MySQL `MySqlRow` column decoder into `ValueEnvelopeV2`.
/// Preserves unsigned 64-bit integers (`UInt64`) and arbitrary-precision `DECIMAL` (`BigDecimal`).
pub fn mysql_row_value_to_envelope_v2(
    row: &MySqlRow,
    idx: usize,
) -> Result<ValueEnvelopeV2, DriverError> {
    let raw = row
        .try_get_raw(idx)
        .map_err(|e| DriverError::Internal(e.to_string()))?;
    if raw.is_null() {
        return Ok(ValueEnvelopeV2::Null { nullable: true });
    }

    let type_name = row.column(idx).type_info().name();
    match type_name {
        "TINYINT" | "SMALLINT" | "INT" | "BIGINT" => {
            let v: i64 = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::Int64 {
                text: v.to_string(),
                signed: true,
            })
        }
        "TINYINT UNSIGNED" | "SMALLINT UNSIGNED" | "INT UNSIGNED" | "BIGINT UNSIGNED" => {
            let v: u64 = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::UInt64 {
                text: v.to_string(),
            })
        }
        "DECIMAL" | "NEWDECIMAL" => {
            let v: BigDecimal = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            let scale = u16::try_from(v.fractional_digit_count().max(0)).ok();
            Ok(ValueEnvelopeV2::Decimal {
                text: v.to_string(),
                precision: None,
                scale,
            })
        }
        "FLOAT" => {
            let v: f32 = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(encode_mysql_float(f64::from(v)))
        }
        "DOUBLE" => {
            let v: f64 = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(encode_mysql_float(v))
        }
        "JSON" => {
            let v: serde_json::Value = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::Json {
                text: v.to_string(),
                binary: false,
            })
        }
        "TIMESTAMP" => {
            let v: DateTime<Utc> = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::Timestamp {
                text: v.to_rfc3339(),
                offset_minutes: Some(0),
            })
        }
        "DATETIME" => {
            let v: NaiveDateTime = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::Timestamp {
                text: v.format("%Y-%m-%dT%H:%M:%S%.f").to_string(),
                offset_minutes: None,
            })
        }
        "DATE" => {
            let v: NaiveDate = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::Timestamp {
                text: v.format("%Y-%m-%d").to_string(),
                offset_minutes: None,
            })
        }
        "TIME" => {
            let v: NaiveTime = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::Text {
                text: v.format("%H:%M:%S%.f").to_string(),
            })
        }
        "BLOB" | "TINYBLOB" | "MEDIUMBLOB" | "LONGBLOB" | "BINARY" | "VARBINARY" => {
            let bytes: Vec<u8> = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(encode_mysql_blob(&bytes))
        }
        _ => {
            let s: String = row
                .try_get(idx)
                .map_err(|e| DriverError::UnsupportedValue(format!("{type_name}: {e}")))?;
            Ok(ValueEnvelopeV2::Text { text: s })
        }
    }
}

pub fn encode_mysql_float(v: f64) -> ValueEnvelopeV2 {
    if v.is_nan() {
        ValueEnvelopeV2::Float64 {
            text: "NaN".into(),
            special: Some(FloatSpecial::NaN),
            precision_unknown: false,
        }
    } else if v.is_infinite() {
        let (text, special) = if v.is_sign_positive() {
            ("Infinity".into(), FloatSpecial::PositiveInfinity)
        } else {
            ("-Infinity".into(), FloatSpecial::NegativeInfinity)
        };
        ValueEnvelopeV2::Float64 {
            text,
            special: Some(special),
            precision_unknown: false,
        }
    } else {
        ValueEnvelopeV2::Float64 {
            text: v.to_string(),
            special: None,
            precision_unknown: false,
        }
    }
}

pub fn encode_mysql_blob(bytes: &[u8]) -> ValueEnvelopeV2 {
    const PREVIEW_LIMIT: usize = 32;
    let preview_len = bytes.len().min(PREVIEW_LIMIT);
    let mut hex = String::with_capacity(preview_len * 2);
    for b in &bytes[..preview_len] {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    ValueEnvelopeV2::Blob {
        byte_len: bytes.len() as u64,
        preview_hex: hex,
        truncated: bytes.len() > PREVIEW_LIMIT,
    }
}
