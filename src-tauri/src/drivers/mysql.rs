use crate::api::connection::{CatalogDiscoveryResponse, TlsMode};
use crate::api::protocol_v1::{FloatSpecial, ValueEnvelopeV2};
use crate::api::schema::compute_full_schema_hash;
use crate::drivers::cancel::{
    compute_mysql_backend_fingerprint, verify_mysql_kill_target, CancelResult,
    MysqlObservedProcess, MysqlProcessTarget,
};
use crate::drivers::error::{redact_connection_error, DriverError};
use crate::drivers::tunnel::{establish_tunnel, ActiveTunnel};
use crate::drivers::{
    BackendIdentity, ColumnMeta, ConnectionGeneration, ConnectionLease, DriverCapabilities,
    DriverConnectionConfig, DriverFuture, EngineKind, ForeignKeyMeta, IndexMeta, PingInfo,
    QueryLease, RivetDriver, RoutineKind, RoutineMeta, SchemaObjectDetail, SchemaObjectKind,
    SchemaObjectListResponse, SchemaSnapshot, TableMeta, TriggerMeta, ViewMeta,
};
use crate::security::sql_guard::{
    DefaultSqlGuard, SqlDialect, SqlExecutionMode, SqlGuard, SqlGuardRequest,
};
use bigdecimal::BigDecimal;
use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use futures_util::TryStreamExt;
use sqlx::mysql::{
    MySql, MySqlConnectOptions, MySqlConnection, MySqlPoolOptions, MySqlRow, MySqlSslMode,
};
use sqlx::pool::PoolConnection;
use sqlx::{Column, Connection as SqlxConnection, MySqlPool, Row, Type, TypeInfo, ValueRef};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use uuid::Uuid;

struct MysqlPoolPair {
    generation: u64,
    query_pool: MySqlPool,
    /// Dedicated control pool reserved strictly for verified `KILL QUERY` inspection/signaling.
    control_pool: MySqlPool,
    tunnel: Option<ActiveTunnel>,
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

    /// Returns a cloned `control_pool` handle for activity monitoring and safe `KILL QUERY`.
    pub fn control_pool(&self, conn_id: &str) -> Option<MySqlPool> {
        self.pools
            .lock()
            .unwrap()
            .get(conn_id)
            .map(|p| p.control_pool.clone())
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
    /// Lists databases visible to the authenticated MySQL account.
    pub async fn discover_catalog(
        &self,
        lease: &ConnectionLease,
    ) -> Result<CatalogDiscoveryResponse, DriverError> {
        let (pool, _) = self.resolve_pools(lease)?;
        let current_database: Option<String> = sqlx::query_scalar("SELECT DATABASE()")
            .fetch_optional(&pool)
            .await
            .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?
            .flatten();
        let db_rows = sqlx::query("SHOW DATABASES")
            .fetch_all(&pool)
            .await
            .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;
        let mut databases = Vec::with_capacity(db_rows.len());
        for row in db_rows {
            if let Ok(name) = mysql_text(&row, 0) {
                databases.push(name);
            }
        }
        databases.sort();
        Ok(CatalogDiscoveryResponse {
            engine: EngineKind::Mysql,
            current_database: current_database.clone(),
            current_schema: current_database,
            databases,
            schemas: Vec::new(),
        })
    }

    pub async fn list_objects(
        &self,
        lease: &ConnectionLease,
        schema: Option<&str>,
        kind: SchemaObjectKind,
    ) -> Result<SchemaObjectListResponse, DriverError> {
        let (pool, _) = self.resolve_pools(lease)?;
        let filter_schema = schema.map(str::trim).filter(|s| !s.is_empty());
        let mut resp = SchemaObjectListResponse {
            conn_id: lease.conn_id.clone(),
            generation: lease.generation.0,
            schema: filter_schema.map(str::to_string),
            kind,
            tables: Vec::new(),
            views: Vec::new(),
            indexes: Vec::new(),
            triggers: Vec::new(),
            routines: Vec::new(),
        };
        match kind {
            SchemaObjectKind::Table => {
                resp.tables = collect_mysql_tables(&pool, filter_schema).await?;
            }
            SchemaObjectKind::View => {
                resp.views = collect_mysql_views(&pool, filter_schema).await?;
            }
            SchemaObjectKind::Index => {
                resp.indexes = collect_mysql_indexes(&pool, filter_schema).await?;
            }
            SchemaObjectKind::Trigger => {
                resp.triggers = collect_mysql_triggers(&pool, filter_schema).await?;
            }
            SchemaObjectKind::Function => {
                resp.routines = collect_mysql_routines(&pool, filter_schema)
                    .await?
                    .into_iter()
                    .filter(|r| r.kind == RoutineKind::Function)
                    .collect();
            }
            SchemaObjectKind::Procedure => {
                resp.routines = collect_mysql_routines(&pool, filter_schema)
                    .await?
                    .into_iter()
                    .filter(|r| r.kind == RoutineKind::Procedure)
                    .collect();
            }
        }
        Ok(resp)
    }

    pub async fn object_detail(
        &self,
        lease: &ConnectionLease,
        schema: Option<&str>,
        kind: SchemaObjectKind,
        name: &str,
        table_name: Option<&str>,
    ) -> Result<SchemaObjectDetail, DriverError> {
        let (pool, _) = self.resolve_pools(lease)?;
        let filter_schema = schema.map(str::trim).filter(|s| !s.is_empty());
        let q = |s: &str| format!("`{}`", s.replace('`', "``"));
        let qualify = |sc: Option<&str>, obj: &str| match sc.filter(|s| !s.is_empty()) {
            Some(s) => format!("{}.{}", q(s), q(obj)),
            None => q(obj),
        };
        match kind {
            SchemaObjectKind::Table => {
                let tables = collect_mysql_tables(&pool, filter_schema).await?;
                let tbl = tables.into_iter().find(|t| t.name == name).ok_or_else(|| {
                    DriverError::InvalidRequest(format!("table '{name}' not found"))
                })?;
                let show_sql = format!(
                    "SHOW CREATE TABLE {}",
                    qualify(tbl.schema.as_deref(), &tbl.name)
                );
                let ddl = sqlx::query(&show_sql)
                    .fetch_optional(&pool)
                    .await
                    .ok()
                    .flatten()
                    .and_then(|r| mysql_text(&r, 1).ok())
                    .unwrap_or_default();
                Ok(SchemaObjectDetail {
                    conn_id: lease.conn_id.clone(),
                    generation: lease.generation.0,
                    kind,
                    schema: tbl.schema.clone(),
                    name: tbl.name.clone(),
                    table_name: Some(tbl.name.clone()),
                    ddl_sql: ddl,
                    table: Some(tbl),
                    view: None,
                    index: None,
                    trigger: None,
                    routine: None,
                })
            }
            SchemaObjectKind::View => {
                let views = collect_mysql_views(&pool, filter_schema).await?;
                let v = views.into_iter().find(|v| v.name == name).ok_or_else(|| {
                    DriverError::InvalidRequest(format!("view '{name}' not found"))
                })?;
                let show_sql =
                    format!("SHOW CREATE VIEW {}", qualify(v.schema.as_deref(), &v.name));
                let ddl = sqlx::query(&show_sql)
                    .fetch_optional(&pool)
                    .await
                    .ok()
                    .flatten()
                    .and_then(|r| mysql_text(&r, 1).ok())
                    .or_else(|| v.definition_sql.clone())
                    .unwrap_or_default();
                Ok(SchemaObjectDetail {
                    conn_id: lease.conn_id.clone(),
                    generation: lease.generation.0,
                    kind,
                    schema: v.schema.clone(),
                    name: v.name.clone(),
                    table_name: None,
                    ddl_sql: ddl,
                    table: None,
                    view: Some(v),
                    index: None,
                    trigger: None,
                    routine: None,
                })
            }
            SchemaObjectKind::Index => {
                let indexes = collect_mysql_indexes(&pool, filter_schema).await?;
                let idx = indexes
                    .into_iter()
                    .find(|i| {
                        i.name == name
                            && table_name.is_none_or(|t| t.is_empty() || i.table_name == t)
                    })
                    .ok_or_else(|| {
                        DriverError::InvalidRequest(format!("index '{name}' not found"))
                    })?;
                let cols = idx
                    .columns
                    .iter()
                    .map(|c| q(c))
                    .collect::<Vec<_>>()
                    .join(", ");
                let ddl = if idx.is_primary {
                    format!(
                        "ALTER TABLE {} ADD PRIMARY KEY ({cols});",
                        q(&idx.table_name)
                    )
                } else {
                    let uniq = if idx.unique { "UNIQUE " } else { "" };
                    format!(
                        "CREATE {uniq}INDEX {} ON {} ({cols});",
                        q(&idx.name),
                        q(&idx.table_name)
                    )
                };
                Ok(SchemaObjectDetail {
                    conn_id: lease.conn_id.clone(),
                    generation: lease.generation.0,
                    kind,
                    schema: idx.schema.clone(),
                    name: idx.name.clone(),
                    table_name: Some(idx.table_name.clone()),
                    ddl_sql: ddl,
                    table: None,
                    view: None,
                    index: Some(idx),
                    trigger: None,
                    routine: None,
                })
            }
            SchemaObjectKind::Trigger => {
                let triggers = collect_mysql_triggers(&pool, filter_schema).await?;
                let tr = triggers
                    .into_iter()
                    .find(|t| t.name == name)
                    .ok_or_else(|| {
                        DriverError::InvalidRequest(format!("trigger '{name}' not found"))
                    })?;
                let show_sql = format!(
                    "SHOW CREATE TRIGGER {}",
                    qualify(tr.schema.as_deref(), &tr.name)
                );
                let ddl = sqlx::query(&show_sql)
                    .fetch_optional(&pool)
                    .await
                    .ok()
                    .flatten()
                    .and_then(|r| mysql_text(&r, 2).ok())
                    .or_else(|| tr.definition_sql.clone())
                    .unwrap_or_default();
                Ok(SchemaObjectDetail {
                    conn_id: lease.conn_id.clone(),
                    generation: lease.generation.0,
                    kind,
                    schema: tr.schema.clone(),
                    name: tr.name.clone(),
                    table_name: Some(tr.table_name.clone()),
                    ddl_sql: ddl,
                    table: None,
                    view: None,
                    index: None,
                    trigger: Some(tr),
                    routine: None,
                })
            }
            SchemaObjectKind::Function | SchemaObjectKind::Procedure => {
                let want_kind = if kind == SchemaObjectKind::Procedure {
                    RoutineKind::Procedure
                } else {
                    RoutineKind::Function
                };
                let routines = collect_mysql_routines(&pool, filter_schema).await?;
                let r = routines
                    .into_iter()
                    .find(|r| r.name == name && r.kind == want_kind)
                    .ok_or_else(|| {
                        DriverError::InvalidRequest(format!("routine '{name}' not found"))
                    })?;
                let kw = if want_kind == RoutineKind::Procedure {
                    "PROCEDURE"
                } else {
                    "FUNCTION"
                };
                let show_sql =
                    format!("SHOW CREATE {kw} {}", qualify(r.schema.as_deref(), &r.name));
                let ddl = sqlx::query(&show_sql)
                    .fetch_optional(&pool)
                    .await
                    .ok()
                    .flatten()
                    .and_then(|row| mysql_text(&row, 2).ok())
                    .or_else(|| r.definition_sql.clone())
                    .unwrap_or_default();
                Ok(SchemaObjectDetail {
                    conn_id: lease.conn_id.clone(),
                    generation: lease.generation.0,
                    kind,
                    schema: r.schema.clone(),
                    name: r.name.clone(),
                    table_name: None,
                    ddl_sql: ddl,
                    table: None,
                    view: None,
                    index: None,
                    trigger: None,
                    routine: Some(r),
                })
            }
        }
    }
}

/// Decodes a MySQL metadata value that is text in meaning but may be exposed by
/// the server as either `VARCHAR` or `VARBINARY`.
///
/// Some MySQL-compatible servers report `information_schema` identifier columns
/// (`TABLE_SCHEMA`, `TABLE_NAME`, `COLUMN_NAME`, etc.) as `VARBINARY`. `sqlx`
/// correctly rejects decoding those values directly into `String`, so retry
/// with the wire bytes and preserve the metadata as UTF-8 text.
fn mysql_text(row: &MySqlRow, idx: usize) -> Result<String, DriverError> {
    match row.try_get::<String, _>(idx) {
        Ok(value) => Ok(value),
        Err(string_err) => {
            let bytes: Vec<u8> = row.try_get(idx).map_err(|bytes_err| {
                DriverError::Internal(format!(
                    "failed to decode MySQL metadata column {idx} as text ({string_err}) \
                     or bytes ({bytes_err})"
                ))
            })?;
            Ok(String::from_utf8_lossy(&bytes).into_owned())
        }
    }
}

fn mysql_optional_text(row: &MySqlRow, idx: usize) -> Option<String> {
    match row.try_get::<Option<String>, _>(idx) {
        Ok(value) => value,
        Err(_) => row
            .try_get::<Option<Vec<u8>>, _>(idx)
            .ok()
            .flatten()
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned()),
    }
}

async fn collect_mysql_databases(pool: &MySqlPool, current_db: Option<&str>) -> Vec<String> {
    let mut raw = Vec::new();
    if let Ok(db_rows) = sqlx::query("SHOW DATABASES").fetch_all(pool).await {
        for row in db_rows {
            if let Ok(name) = mysql_text(&row, 0) {
                raw.push(name);
            }
        }
    }
    merge_mysql_database_names(raw, current_db)
}

fn merge_mysql_database_names(raw: Vec<String>, current_db: Option<&str>) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut databases: Vec<String> = Vec::new();
    for name in raw {
        let trimmed = name.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            databases.push(trimmed.to_string());
        }
    }
    if let Some(cur) = current_db.map(str::trim).filter(|s| !s.is_empty()) {
        if seen.insert(cur.to_string()) {
            databases.push(cur.to_string());
        }
    }
    databases.sort();
    databases
}

async fn collect_mysql_tables(
    pool: &MySqlPool,
    schema: Option<&str>,
) -> Result<Vec<TableMeta>, DriverError> {
    let pk_rows = sqlx::query(
        "SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME
         FROM information_schema.KEY_COLUMN_USAGE
         WHERE CONSTRAINT_NAME = 'PRIMARY'
           AND TABLE_SCHEMA = COALESCE(?, DATABASE())",
    )
    .bind(schema)
    .fetch_all(pool)
    .await
    .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

    let mut pk_set: HashSet<(String, String, String)> = HashSet::new();
    for row in pk_rows {
        let s = mysql_text(&row, 0)?;
        let t = mysql_text(&row, 1)?;
        let c = mysql_text(&row, 2)?;
        pk_set.insert((s, t, c));
    }

    let fk_rows = sqlx::query(
        "SELECT kcu.TABLE_SCHEMA, kcu.TABLE_NAME, kcu.COLUMN_NAME,
                kcu.REFERENCED_TABLE_NAME, kcu.REFERENCED_COLUMN_NAME,
                kcu.ORDINAL_POSITION
         FROM information_schema.KEY_COLUMN_USAGE kcu
         WHERE kcu.TABLE_SCHEMA = COALESCE(?, DATABASE())
           AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
         ORDER BY kcu.TABLE_NAME, kcu.ORDINAL_POSITION",
    )
    .bind(schema)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    let mut fks_by_table: HashMap<(String, String), Vec<ForeignKeyMeta>> = HashMap::new();
    for row in fk_rows {
        let s = match mysql_text(&row, 0) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let t = match mysql_text(&row, 1) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let fc = match mysql_text(&row, 2) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let tt = match mysql_text(&row, 3) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let tc = match mysql_text(&row, 4) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let seq: i64 = row.try_get::<u32, _>(5).map(i64::from).unwrap_or(0);
        fks_by_table
            .entry((s, t))
            .or_default()
            .push(ForeignKeyMeta {
                from_column: fc,
                to_table: tt,
                to_column: tc,
                constraint_id: None,
                seq,
                on_update: None,
                on_delete: None,
            });
    }

    #[derive(Default)]
    struct MysqlTableStats {
        row_count_estimate: Option<u64>,
        data_length_bytes: Option<u64>,
        engine: Option<String>,
        update_time: Option<String>,
        comment: Option<String>,
    }

    let mut stats_by_table: BTreeMap<(String, String), MysqlTableStats> = BTreeMap::new();
    let table_stat_rows = sqlx::query(
        "SELECT TABLE_SCHEMA,
                TABLE_NAME,
                CAST(TABLE_ROWS AS SIGNED) AS table_rows,
                CAST(DATA_LENGTH AS SIGNED) AS data_length,
                ENGINE,
                DATE_FORMAT(UPDATE_TIME, '%Y-%m-%d %H:%i:%s') AS update_time,
                TABLE_COMMENT
         FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = COALESCE(?, DATABASE())
           AND TABLE_TYPE = 'BASE TABLE'",
    )
    .bind(schema)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    for row in table_stat_rows {
        let (Ok(s), Ok(t)) = (mysql_text(&row, 0), mysql_text(&row, 1)) else {
            continue;
        };
        let row_count_estimate = row
            .try_get::<Option<i64>, _>(2)
            .ok()
            .flatten()
            .and_then(|v| u64::try_from(v).ok())
            .or_else(|| row.try_get::<Option<u64>, _>(2).ok().flatten());
        let data_length_bytes = row
            .try_get::<Option<i64>, _>(3)
            .ok()
            .flatten()
            .and_then(|v| u64::try_from(v).ok())
            .or_else(|| row.try_get::<Option<u64>, _>(3).ok().flatten());
        let engine = mysql_optional_text(&row, 4).filter(|v| !v.trim().is_empty());
        let update_time = mysql_optional_text(&row, 5).filter(|v| !v.trim().is_empty());
        let comment = mysql_optional_text(&row, 6).filter(|v| !v.trim().is_empty());
        stats_by_table.insert(
            (s, t),
            MysqlTableStats {
                row_count_estimate,
                data_length_bytes,
                engine,
                update_time,
                comment,
            },
        );
    }

    let col_rows = sqlx::query(
        "SELECT c.TABLE_SCHEMA, c.TABLE_NAME, c.COLUMN_NAME, c.COLUMN_TYPE, (c.IS_NULLABLE = 'YES') AS nullable
         FROM information_schema.COLUMNS c
         JOIN information_schema.TABLES t
           ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
         WHERE c.TABLE_SCHEMA = COALESCE(?, DATABASE())
           AND t.TABLE_TYPE = 'BASE TABLE'
         ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION",
    )
    .bind(schema)
    .fetch_all(pool)
    .await
    .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

    let mut grouped: BTreeMap<(String, String), Vec<ColumnMeta>> = BTreeMap::new();
    for row in col_rows {
        let schema = mysql_text(&row, 0)?;
        let table = mysql_text(&row, 1)?;
        let col_name = mysql_text(&row, 2)?;
        let data_type = mysql_text(&row, 3)?;
        let nullable: bool = row.try_get::<i64, _>(4).map(|n| n != 0).unwrap_or(true);
        let is_primary_key = pk_set.contains(&(schema.clone(), table.clone(), col_name.clone()));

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

    Ok(grouped
        .into_iter()
        .map(|((schema, name), columns)| {
            let fks = fks_by_table
                .remove(&(schema.clone(), name.clone()))
                .unwrap_or_default();
            let stats = stats_by_table
                .remove(&(schema.clone(), name.clone()))
                .unwrap_or_default();
            TableMeta {
                schema: Some(schema),
                name,
                columns,
                foreign_keys: fks,
                row_count_estimate: stats.row_count_estimate,
                data_length_bytes: stats.data_length_bytes,
                engine: stats.engine,
                update_time: stats.update_time,
                comment: stats.comment,
            }
        })
        .collect())
}

async fn collect_mysql_views(
    pool: &MySqlPool,
    schema: Option<&str>,
) -> Result<Vec<ViewMeta>, DriverError> {
    let rows = sqlx::query(
        "SELECT TABLE_SCHEMA, TABLE_NAME, VIEW_DEFINITION
         FROM information_schema.VIEWS
         WHERE TABLE_SCHEMA = COALESCE(?, DATABASE())
         ORDER BY TABLE_NAME",
    )
    .bind(schema)
    .fetch_all(pool)
    .await
    .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

    let col_rows = sqlx::query(
        "SELECT c.TABLE_SCHEMA, c.TABLE_NAME, c.COLUMN_NAME, c.COLUMN_TYPE,
                (c.IS_NULLABLE = 'YES') AS is_nullable
         FROM information_schema.COLUMNS c
         INNER JOIN information_schema.VIEWS v
           ON v.TABLE_SCHEMA = c.TABLE_SCHEMA AND v.TABLE_NAME = c.TABLE_NAME
         WHERE c.TABLE_SCHEMA = COALESCE(?, DATABASE())
         ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION",
    )
    .bind(schema)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    let mut cols_by_view: HashMap<(String, String), Vec<ColumnMeta>> = HashMap::new();
    for crow in col_rows {
        let Ok(schema) = mysql_text(&crow, 0) else {
            continue;
        };
        let Ok(table) = mysql_text(&crow, 1) else {
            continue;
        };
        let Ok(col_name) = mysql_text(&crow, 2) else {
            continue;
        };
        let Ok(data_type) = mysql_text(&crow, 3) else {
            continue;
        };
        let nullable: bool = crow.try_get::<i64, _>(4).map(|n| n != 0).unwrap_or(true);
        cols_by_view
            .entry((schema, table))
            .or_default()
            .push(ColumnMeta {
                name: col_name,
                data_type,
                nullable,
                is_primary_key: false,
            });
    }

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let schema = mysql_text(&row, 0)?;
        let name = mysql_text(&row, 1)?;
        let definition_sql = mysql_optional_text(&row, 2);
        let columns = cols_by_view
            .remove(&(schema.clone(), name.clone()))
            .unwrap_or_default();
        out.push(ViewMeta {
            schema: Some(schema),
            name,
            columns,
            definition_sql,
            is_materialized: false,
        });
    }
    Ok(out)
}

async fn collect_mysql_indexes(
    pool: &MySqlPool,
    schema: Option<&str>,
) -> Result<Vec<IndexMeta>, DriverError> {
    let rows = sqlx::query(
        "SELECT TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SEQ_IN_INDEX, INDEX_TYPE
         FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = COALESCE(?, DATABASE())
         ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX",
    )
    .bind(schema)
    .fetch_all(pool)
    .await
    .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

    let mut grouped: BTreeMap<(String, String, String), IndexMeta> = BTreeMap::new();
    for row in rows {
        let schema = mysql_text(&row, 0)?;
        let table_name = mysql_text(&row, 1)?;
        let idx_name = mysql_text(&row, 2)?;
        let non_unique: i64 = row.try_get(3).unwrap_or(1);
        let col_name = mysql_optional_text(&row, 4).unwrap_or_default();
        let method = mysql_optional_text(&row, 6);

        let entry = grouped
            .entry((schema.clone(), table_name.clone(), idx_name.clone()))
            .or_insert_with(|| IndexMeta {
                schema: Some(schema),
                is_primary: idx_name == "PRIMARY",
                name: idx_name,
                table_name,
                columns: Vec::new(),
                unique: non_unique == 0,
                method,
                definition_sql: None,
            });
        if !col_name.is_empty() {
            entry.columns.push(col_name);
        }
    }
    Ok(grouped.into_values().collect())
}

async fn collect_mysql_triggers(
    pool: &MySqlPool,
    schema: Option<&str>,
) -> Result<Vec<TriggerMeta>, DriverError> {
    let rows = sqlx::query(
        "SELECT TRIGGER_SCHEMA, TRIGGER_NAME, EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT
         FROM information_schema.TRIGGERS
         WHERE TRIGGER_SCHEMA = COALESCE(?, DATABASE())
         ORDER BY EVENT_OBJECT_TABLE, TRIGGER_NAME",
    )
    .bind(schema)
    .fetch_all(pool)
    .await
    .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let schema = mysql_text(&row, 0)?;
        let name = mysql_text(&row, 1)?;
        let table_name = mysql_text(&row, 2)?;
        let timing = mysql_optional_text(&row, 3);
        let event = mysql_optional_text(&row, 4);
        let stmt = mysql_optional_text(&row, 5);
        out.push(TriggerMeta {
            schema: Some(schema),
            name,
            table_name,
            timing,
            events: event.into_iter().collect(),
            definition_sql: stmt,
        });
    }
    Ok(out)
}

async fn collect_mysql_routines(
    pool: &MySqlPool,
    schema: Option<&str>,
) -> Result<Vec<RoutineMeta>, DriverError> {
    let rows = sqlx::query(
        "SELECT ROUTINE_SCHEMA, ROUTINE_NAME, ROUTINE_TYPE, DTD_IDENTIFIER, ROUTINE_DEFINITION
         FROM information_schema.ROUTINES
         WHERE ROUTINE_SCHEMA = COALESCE(?, DATABASE())
         ORDER BY ROUTINE_TYPE, ROUTINE_NAME",
    )
    .bind(schema)
    .fetch_all(pool)
    .await
    .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

    let param_rows = sqlx::query(
        "SELECT SPECIFIC_SCHEMA, SPECIFIC_NAME, ROUTINE_TYPE, PARAMETER_MODE, PARAMETER_NAME, DTD_IDENTIFIER
         FROM information_schema.PARAMETERS
         WHERE SPECIFIC_SCHEMA = COALESCE(?, DATABASE())
           AND ORDINAL_POSITION > 0
         ORDER BY SPECIFIC_NAME, ORDINAL_POSITION",
    )
    .bind(schema)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    let mut params_by_routine: HashMap<(String, String, String), Vec<String>> = HashMap::new();
    for prow in param_rows {
        let Ok(schema) = mysql_text(&prow, 0) else {
            continue;
        };
        let Ok(name) = mysql_text(&prow, 1) else {
            continue;
        };
        let rtype = mysql_optional_text(&prow, 2)
            .unwrap_or_default()
            .to_uppercase();
        let mode = mysql_optional_text(&prow, 3).unwrap_or_default();
        let pname = mysql_optional_text(&prow, 4).unwrap_or_default();
        let dtype = mysql_optional_text(&prow, 5).unwrap_or_default();
        let mut piece = String::new();
        if !mode.is_empty() && !(rtype == "FUNCTION" && mode.eq_ignore_ascii_case("IN")) {
            piece.push_str(&mode);
            piece.push(' ');
        }
        if !pname.is_empty() {
            piece.push_str(&pname);
            piece.push(' ');
        }
        piece.push_str(&dtype);
        let trimmed = piece.trim().to_string();
        if !trimmed.is_empty() {
            params_by_routine
                .entry((schema, name, rtype))
                .or_default()
                .push(trimmed);
        }
    }

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let schema = mysql_text(&row, 0)?;
        let name = mysql_text(&row, 1)?;
        let rtype = mysql_optional_text(&row, 2).unwrap_or_default();
        let return_type = mysql_optional_text(&row, 3);
        let definition_sql = mysql_optional_text(&row, 4);
        let arguments = params_by_routine
            .remove(&(schema.clone(), name.clone(), rtype.to_uppercase()))
            .filter(|list| !list.is_empty())
            .map(|list| list.join(", "));
        out.push(RoutineMeta {
            schema: Some(schema),
            name,
            kind: if rtype.eq_ignore_ascii_case("PROCEDURE") {
                RoutineKind::Procedure
            } else {
                RoutineKind::Function
            },
            language: Some("SQL".into()),
            return_type,
            arguments,
            definition_sql,
        });
    }
    Ok(out)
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
            let has_custom_tls = cfg
                .tls
                .ca_cert_path
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
                || cfg
                    .tls
                    .client_cert_path
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
                || cfg
                    .tls
                    .client_key_path
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
                || cfg.resolved_secrets.tls_client_key_pem.is_some()
                || matches!(cfg.tls.mode, TlsMode::VerifyCa | TlsMode::VerifyFull);
            let needs_tunnel = cfg.ssh.enabled || cfg.proxy.enabled;
            let use_options = has_custom_tls || needs_tunnel || cfg.ephemeral_uri.is_none();

            let (query_pool, control_pool, tunnel) = if !use_options {
                let uri = cfg.ephemeral_uri.clone().ok_or_else(|| {
                    DriverError::InvalidRequest(
                        "MySQL connect requires resolved credentials (ephemeral_uri)".into(),
                    )
                })?;
                let qp = MySqlPoolOptions::new()
                    .max_connections(4)
                    .acquire_timeout(Duration::from_secs(8))
                    .connect(&uri)
                    .await
                    .map_err(|e| {
                        DriverError::ConnectionFailed(redact_connection_error(&e.to_string()))
                    })?;
                let cp = MySqlPoolOptions::new()
                    .max_connections(1)
                    .acquire_timeout(Duration::from_secs(8))
                    .connect(&uri)
                    .await
                    .map_err(|e| {
                        DriverError::ConnectionFailed(redact_connection_error(&e.to_string()))
                    })?;
                (qp, cp, None)
            } else {
                cfg.tls
                    .validate()
                    .map_err(|e| DriverError::TlsConfigInvalid(e.message))?;
                let target_host = cfg
                    .host
                    .as_deref()
                    .map(str::trim)
                    .filter(|h| !h.is_empty())
                    .ok_or_else(|| {
                        DriverError::InvalidRequest("host is required for MySQL connections".into())
                    })?;
                let target_port = cfg.port.unwrap_or(3306);

                let tunnel = establish_tunnel(
                    &cfg.ssh,
                    &cfg.proxy,
                    cfg.resolved_secrets.ssh_password.as_ref(),
                    cfg.resolved_secrets.ssh_private_key_pem.as_ref(),
                    cfg.resolved_secrets.ssh_passphrase.as_ref(),
                    cfg.resolved_secrets.proxy_password.as_ref(),
                    target_host,
                    target_port,
                )
                .await?;

                let (dial_host, dial_port) = match tunnel.as_ref() {
                    Some(t) => ("127.0.0.1", t.local_port()),
                    None => (target_host, target_port),
                };

                let ssl_mode = match cfg.tls.mode {
                    TlsMode::Disable if cfg.tls.enabled => MySqlSslMode::Required,
                    TlsMode::Disable => MySqlSslMode::Disabled,
                    TlsMode::Prefer => MySqlSslMode::Preferred,
                    TlsMode::Require => MySqlSslMode::Required,
                    TlsMode::VerifyCa => MySqlSslMode::VerifyCa,
                    TlsMode::VerifyFull => MySqlSslMode::VerifyIdentity,
                };

                let mut opts = MySqlConnectOptions::new()
                    .host(dial_host)
                    .port(dial_port)
                    .ssl_mode(ssl_mode);

                if !cfg.database.trim().is_empty() {
                    opts = opts.database(cfg.database.trim());
                }

                if let Some(ref u) = cfg.username {
                    if !u.trim().is_empty() {
                        opts = opts.username(u.trim());
                    }
                }
                if let Some(ref pwd) = cfg.resolved_secrets.db_password {
                    if let Ok(s) = std::str::from_utf8(pwd.as_bytes()) {
                        if !s.is_empty() {
                            opts = opts.password(s);
                        }
                    }
                }
                if let Some(ref ca) = cfg.tls.ca_cert_path {
                    if !ca.trim().is_empty() {
                        opts = opts.ssl_ca(ca.trim());
                    }
                }
                if let Some(ref cert) = cfg.tls.client_cert_path {
                    if !cert.trim().is_empty() {
                        opts = opts.ssl_client_cert(cert.trim());
                    }
                }
                if let Some(ref key_pem) = cfg.resolved_secrets.tls_client_key_pem {
                    opts = opts.ssl_client_key_from_pem(key_pem.as_bytes());
                } else if let Some(ref kp) = cfg.tls.client_key_path {
                    if !kp.trim().is_empty() {
                        opts = opts.ssl_client_key(kp.trim());
                    }
                }

                let qp = MySqlPoolOptions::new()
                    .max_connections(4)
                    .acquire_timeout(Duration::from_secs(8))
                    .connect_with(opts.clone())
                    .await
                    .map_err(|e| {
                        DriverError::ConnectionFailed(redact_connection_error(&e.to_string()))
                    })?;
                let cp = MySqlPoolOptions::new()
                    .max_connections(1)
                    .acquire_timeout(Duration::from_secs(8))
                    .connect_with(opts)
                    .await
                    .map_err(|e| {
                        DriverError::ConnectionFailed(redact_connection_error(&e.to_string()))
                    })?;
                (qp, cp, tunnel)
            };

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
                        tunnel,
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
            let current_db: Option<String> = sqlx::query_scalar("SELECT DATABASE()")
                .fetch_optional(&pool)
                .await
                .ok()
                .flatten()
                .flatten()
                .map(|s: String| s.trim().to_string())
                .filter(|s| !s.is_empty());

            // Always discover visible databases via `SHOW DATABASES` (falling back
            // to `current_db` if the account cannot run `SHOW DATABASES`) so that
            // selecting or switching to a database never hides sibling databases in
            // the explorer tree.
            let databases = collect_mysql_databases(&pool, current_db.as_deref()).await;

            // Server-level MySQL connection (no default database selected yet):
            // return all visible databases and lazy-load objects when expanded.
            if current_db.is_none() {
                let schema_hash =
                    compute_full_schema_hash(EngineKind::Mysql, &[], &[], &[], &[], &[]);
                return Ok(SchemaSnapshot {
                    conn_id: lease.conn_id,
                    generation: lease.generation.0,
                    schema_hash,
                    schemas: databases,
                    tables: Vec::new(),
                    views: Vec::new(),
                    indexes: Vec::new(),
                    triggers: Vec::new(),
                    routines: Vec::new(),
                });
            }

            let target_schema = current_db.as_deref();
            let tables = collect_mysql_tables(&pool, target_schema).await?;
            let views = collect_mysql_views(&pool, target_schema)
                .await
                .unwrap_or_default();
            let indexes = collect_mysql_indexes(&pool, target_schema)
                .await
                .unwrap_or_default();
            let triggers = collect_mysql_triggers(&pool, target_schema)
                .await
                .unwrap_or_default();
            let routines = collect_mysql_routines(&pool, target_schema)
                .await
                .unwrap_or_default();
            let schema_hash = compute_full_schema_hash(
                EngineKind::Mysql,
                &tables,
                &views,
                &indexes,
                &triggers,
                &routines,
            );
            Ok(SchemaSnapshot {
                conn_id: lease.conn_id,
                generation: lease.generation.0,
                schema_hash,
                schemas: databases,
                tables,
                views,
                indexes,
                triggers,
                routines,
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
            if let Some(mut p) = pair {
                p.query_pool.close().await;
                p.control_pool.close().await;
                if let Some(mut t) = p.tunnel.take() {
                    t.shutdown();
                }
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

    let ty = row.column(idx).type_info();
    match ty.name() {
        // SQLx names TINYINT(1) "BOOLEAN" even for unsigned columns. Use the
        // wire type and flags so values other than 0/1 survive a round trip.
        _ if <i64 as Type<MySql>>::compatible(ty) => {
            let v: i64 = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::Int64 {
                text: v.to_string(),
                signed: true,
            })
        }
        _ if <u64 as Type<MySql>>::compatible(ty) => {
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
            Ok(decode_mysql_binary_or_utf8_text(&bytes))
        }
        _ => {
            let s: String = row
                .try_get(idx)
                .map_err(|e| DriverError::UnsupportedValue(format!("{}: {e}", ty.name())))?;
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

/// Decodes MySQL wire bytes flagged with `BINARY_FLAG` (`BLOB` / `LONGBLOB` / `VARBINARY` / `BINARY`).
///
/// `sqlx-mysql` 0.8 discards column collation IDs and maps any `*_bin`-collated string expression
/// (such as `JSON_UNQUOTE(JSON_EXTRACT(...))`, `col->>'$.path'`, `GROUP_CONCAT`, or
/// `VARCHAR/TEXT COLLATE utf8mb4_bin`) to `LONGBLOB` / `BLOB` / `VARBINARY` / `BINARY`.
/// Bounded printable UTF-8 text (no NUL or non-whitespace control chars) is promoted to
/// `ValueEnvelopeV2::Text`, while true binary payloads remain `ValueEnvelopeV2::Blob`.
pub fn decode_mysql_binary_or_utf8_text(bytes: &[u8]) -> ValueEnvelopeV2 {
    const MAX_INLINE_TEXT_PROMOTE_BYTES: usize = 64 * 1024;
    if bytes.len() <= MAX_INLINE_TEXT_PROMOTE_BYTES {
        if let Ok(text) = std::str::from_utf8(bytes) {
            let is_printable_text = text
                .chars()
                .all(|ch| !ch.is_control() || matches!(ch, '\t' | '\n' | '\r'));
            if is_printable_text {
                return ValueEnvelopeV2::Text {
                    text: text.to_string(),
                };
            }
        }
    }
    encode_mysql_blob(bytes)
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

#[cfg(test)]
mod tests {
    use super::merge_mysql_database_names;

    #[test]
    fn merge_mysql_database_names_preserves_all_sibling_databases_when_active_db_is_set() {
        let merged = merge_mysql_database_names(
            vec![
                "sys".into(),
                "rivet_test".into(),
                "mysql".into(),
                "information_schema".into(),
                "performance_schema".into(),
                "rivet_test".into(),
                "  ".into(),
            ],
            Some("rivet_test"),
        );
        assert_eq!(
            merged,
            vec![
                "information_schema",
                "mysql",
                "performance_schema",
                "rivet_test",
                "sys",
            ]
        );
    }

    #[test]
    fn merge_mysql_database_names_falls_back_to_current_db_when_show_databases_is_empty() {
        let merged = merge_mysql_database_names(Vec::new(), Some("rivet_test"));
        assert_eq!(merged, vec!["rivet_test"]);
    }

    #[test]
    fn merge_mysql_database_names_handles_server_level_connection_without_current_db() {
        let merged = merge_mysql_database_names(
            vec!["sys".into(), "rivet_test".into(), "mysql".into()],
            None,
        );
        assert_eq!(merged, vec!["mysql", "rivet_test", "sys"]);
    }
}
