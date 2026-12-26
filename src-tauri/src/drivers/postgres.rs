use crate::api::protocol_v1::{ApiError, ErrorCode, FloatSpecial, ValueEnvelopeV2};
use crate::api::schema::compute_stable_schema_hash;
use crate::drivers::cancel::{
    compute_pg_backend_fingerprint, verify_pg_cancel_target, CancelResult, PgBackendTarget,
    PgObservedBackend,
};
use crate::drivers::error::{redact_connection_error, DriverError};
use crate::drivers::value::{bind_decimal, parse_int64_text};
use crate::drivers::{
    BackendIdentity, ColumnMeta, ConnectionGeneration, ConnectionLease, DriverCapabilities,
    DriverConnectionConfig, DriverFuture, EngineKind, PingInfo, QueryLease, RivetDriver,
    SchemaSnapshot, TableMeta,
};
use crate::security::keyring::{CredentialKind, CredentialRef, CredentialStore, SecretBytes};
use crate::security::sql_guard::{
    DefaultSqlGuard, SqlDialect, SqlExecutionMode, SqlGuard, SqlGuardRequest,
};
use crate::storage::meta::{ConnectionRecord, Environment, MetaStore, NewConnectionRecord};
use bigdecimal::BigDecimal;
use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime, NaiveTime};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use sqlx::pool::PoolConnection;
use sqlx::postgres::{PgPoolOptions, PgRow, Postgres};
use sqlx::{Column, Connection as SqlxConnection, PgPool, Row, TypeInfo, ValueRef};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use uuid::Uuid;

struct PgPoolPair {
    generation: u64,
    query_pool: PgPool,
    /// Dedicated control pool reserved strictly for fixed `pg_cancel_backend` verification SQL.
    control_pool: PgPool,
}

/// Dedicated physical PostgreSQL query session pinning ONE `PoolConnection<Postgres>`
/// to its verified `pg_backend_pid()` and server fingerprint for the full lifetime of a query.
/// This guarantees `cancel_backend` targets the exact physical connection executing `sql`,
/// and guarantees dirty connections are detached & closed if `ROLLBACK` fails.
pub struct PgQuerySession {
    conn: PoolConnection<Postgres>,
    query_lease: QueryLease,
    cancel_target: PgBackendTarget,
}

impl PgQuerySession {
    pub fn query_lease(&self) -> &QueryLease {
        &self.query_lease
    }

    pub fn cancel_target(&self) -> &PgBackendTarget {
        &self.cancel_target
    }

    /// Streams read-only rows on THIS EXACT pinned physical connection inside
    /// `BEGIN` + `SET TRANSACTION READ ONLY`, rolling back on exit or detaching & closing
    /// the physical connection if rollback fails (never returning a dirty session to `query_pool`).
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
                dialect: SqlDialect::Postgres,
                sql,
                mode: SqlExecutionMode::ReadOnly,
                allow_multi_statement: false,
            })
            .map_err(|e| DriverError::InvalidRequest(e.to_string()))?;

        sqlx::query("BEGIN")
            .execute(&mut *self.conn)
            .await
            .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

        if let Err(e) = sqlx::query("SET TRANSACTION READ ONLY")
            .execute(&mut *self.conn)
            .await
        {
            if let Err(cleanup_err) = Self::rollback_or_close_dirty(self.conn).await {
                return Err(DriverError::Internal(format!(
                    "{}; cleanup: {cleanup_err}",
                    redact_connection_error(&e.to_string())
                )));
            }
            return Err(DriverError::Internal(redact_connection_error(
                &e.to_string(),
            )));
        }

        let mut columns: Vec<String> = Vec::new();
        let query_res: Result<(), DriverError> = async {
            let mut stream = sqlx::query(sql).fetch(&mut *self.conn);
            while let Some(pg_row) = stream
                .try_next()
                .await
                .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?
            {
                if columns.is_empty() {
                    columns = pg_row
                        .columns()
                        .iter()
                        .map(|c| c.name().to_string())
                        .collect();
                }
                let mut cells = Vec::with_capacity(pg_row.len());
                for idx in 0..pg_row.len() {
                    cells.push(pg_row_value_to_envelope_v2(&pg_row, idx)?);
                }
                on_row(&columns, cells)?;
            }
            Ok(())
        }
        .await;

        let cleanup_res = Self::rollback_or_close_dirty(self.conn).await;
        query_res?;
        cleanup_res?;
        Ok(columns)
    }

    async fn rollback_or_close_dirty(
        mut conn: PoolConnection<Postgres>,
    ) -> Result<(), DriverError> {
        if let Err(err) = sqlx::query("ROLLBACK").execute(&mut *conn).await {
            let raw = conn.detach();
            let _ = raw.close().await;
            return Err(DriverError::Internal(format!(
                "PostgreSQL session rollback failed; physical connection detached and closed: {}",
                redact_connection_error(&err.to_string())
            )));
        }
        Ok(())
    }
}

/// PostgreSQL driver backed privately by `sqlx::PgPool` + Tokio + `rustls`.
/// Upper layers interact strictly through object-safe `RivetDriver` and Rivet DTOs.
#[derive(Default)]
pub struct PostgresDriver {
    pools: Mutex<HashMap<String, PgPoolPair>>,
}

impl PostgresDriver {
    pub fn new() -> Self {
        Self::default()
    }

    fn resolve_pools(&self, lease: &ConnectionLease) -> Result<(PgPool, PgPool), DriverError> {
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

    /// Returns a cloned `query_pool` handle for internal driver-level integration tests.
    pub fn query_pool(&self, conn_id: &str) -> Option<PgPool> {
        self.pools
            .lock()
            .unwrap()
            .get(conn_id)
            .map(|p| p.query_pool.clone())
    }

    /// Returns whether an isolated `control_pool` exists alongside `query_pool`.
    pub fn has_separate_control_pool(&self, conn_id: &str) -> bool {
        self.pools.lock().unwrap().contains_key(conn_id)
    }

    /// Synchronizes this driver's pool generation with `ConnectionRegistry` as single source of truth.
    pub fn sync_generation(&self, conn_id: &str, generation: u64) {
        if let Some(pair) = self.pools.lock().unwrap().get_mut(conn_id) {
            pair.generation = generation;
        }
    }

    /// Bumps the driver's internal connection generation so stale leases are rejected immediately.
    pub fn bump_generation(&self, conn_id: &str) -> Result<ConnectionGeneration, DriverError> {
        let mut map = self.pools.lock().unwrap();
        let pair = map
            .get_mut(conn_id)
            .ok_or_else(|| DriverError::ConnectionClosed(conn_id.to_string()))?;
        pair.generation += 1;
        Ok(ConnectionGeneration(pair.generation))
    }

    /// Validates a `ConnectionLease` against this driver's active pool generation.
    pub fn validate_lease(&self, lease: &ConnectionLease) -> Result<(), DriverError> {
        let _ = self.resolve_pools(lease)?;
        Ok(())
    }

    /// Acquires ONE pinned physical `PoolConnection<Postgres>` and captures its exact
    /// `pg_backend_pid()`, database, user, and postmaster start timestamp on that same connection.
    pub async fn begin_query_session(
        &self,
        lease: &ConnectionLease,
        task_id: &str,
    ) -> Result<PgQuerySession, DriverError> {
        let (query_pool, _) = self.resolve_pools(lease)?;
        let mut conn = query_pool
            .acquire()
            .await
            .map_err(|e| DriverError::ConnectionFailed(redact_connection_error(&e.to_string())))?;

        let row = sqlx::query(
            "SELECT pg_backend_pid() AS pid,
                    current_database()::text AS db,
                    current_user::text AS usr,
                    pg_postmaster_start_time()::text AS start_ts",
        )
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| DriverError::ConnectionFailed(redact_connection_error(&e.to_string())))?;

        let pid: i32 = row
            .try_get("pid")
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let database: String = row
            .try_get("db")
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let username: String = row
            .try_get("usr")
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let start_ts: String = row
            .try_get("start_ts")
            .map_err(|e| DriverError::Internal(e.to_string()))?;

        let fingerprint = compute_pg_backend_fingerprint(&database, &username, &start_ts);
        let backend = BackendIdentity {
            server_instance: start_ts,
            process_id: u64::try_from(pid).ok(),
            fingerprint: fingerprint.clone(),
        };

        let query_lease = QueryLease {
            connection: lease.clone(),
            task_id: task_id.to_string(),
            backend: Some(backend),
        };
        let cancel_target = PgBackendTarget {
            task_id: task_id.to_string(),
            pid,
            database,
            username,
            fingerprint,
        };
        Ok(PgQuerySession {
            conn,
            query_lease,
            cancel_target,
        })
    }

    /// Dual-layer read-only query execution for PostgreSQL on a single pinned physical session:
    /// 1. Enforces fail-closed `DefaultSqlGuard` (Postgres dialect, ReadOnly, single-statement).
    /// 2. Acquires a pinned `PgQuerySession` and opens `SET TRANSACTION READ ONLY`.
    /// 3. Streams rows via `sqlx::query::fetch`, decodes via `pg_row_value_to_envelope_v2`,
    ///    and rolls back or detaches/closes dirty connection on failure.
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

    /// Acquires a dedicated PostgreSQL session identity (`pid`, `database`, `username`, `fingerprint`)
    /// for callers that only inspect backend metadata. For cancellable execution, prefer `begin_query_session`.
    pub async fn inspect_query_lease(
        &self,
        lease: &ConnectionLease,
        task_id: &str,
    ) -> Result<(QueryLease, PgBackendTarget), DriverError> {
        let session = self.begin_query_session(lease, task_id).await?;
        Ok((session.query_lease, session.cancel_target))
    }

    /// Issues a verified `pg_cancel_backend` exclusively via `control_pool`.
    /// Checks PID, database, username, server fingerprint, and `pg_signal_backend` privilege first.
    /// Explicitly distinguishes `CancelStatus::Signaled` from `CancelStatus::ConfirmedTerminated`.
    pub async fn cancel_backend(
        &self,
        lease: &ConnectionLease,
        target: &PgBackendTarget,
    ) -> Result<CancelResult, DriverError> {
        let (_, control_pool) = self.resolve_pools(lease)?;

        if target.pid <= 0 {
            return Err(DriverError::CancelSignalFailed(
                "invalid PostgreSQL backend PID (must be > 0)".into(),
            ));
        }

        // Fixed control query — never accepts user SQL
        let caller_user: String = sqlx::query_scalar("SELECT current_user::text")
            .fetch_one(&control_pool)
            .await
            .map_err(|e| {
                DriverError::CancelSignalFailed(redact_connection_error(&e.to_string()))
            })?;

        let observed_row = sqlx::query(
            "SELECT pid,
                    COALESCE(datname::text, '') AS db,
                    COALESCE(usename::text, '') AS usr,
                    pg_postmaster_start_time()::text AS start_ts,
                    (usename = current_user OR pg_has_role(current_user, 'pg_signal_backend', 'MEMBER')) AS can_signal,
                    state::text AS state
             FROM pg_stat_activity
             WHERE pid = $1",
        )
        .bind(target.pid)
        .fetch_optional(&control_pool)
        .await
        .map_err(|e| DriverError::CancelSignalFailed(redact_connection_error(&e.to_string())))?;

        let observed = match observed_row {
            Some(row) => {
                let pid: i32 = row
                    .try_get("pid")
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let db: String = row
                    .try_get("db")
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let usr: String = row
                    .try_get("usr")
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let start_ts: String = row
                    .try_get("start_ts")
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let can_signal: bool = row
                    .try_get("can_signal")
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let state: Option<String> = row.try_get("state").ok();

                Some(PgObservedBackend {
                    pid,
                    fingerprint: compute_pg_backend_fingerprint(&db, &usr, &start_ts),
                    database: db,
                    username: usr,
                    can_signal,
                    state,
                })
            }
            None => None,
        };

        let should_signal = verify_pg_cancel_target(target, observed.as_ref(), &caller_user)?;
        if !should_signal {
            return Ok(CancelResult::already_terminal(
                &target.task_id,
                Some("PostgreSQL backend session no longer active".into()),
            ));
        }

        let signaled: bool = sqlx::query_scalar("SELECT pg_cancel_backend($1)")
            .bind(target.pid)
            .fetch_one(&control_pool)
            .await
            .map_err(|e| {
                DriverError::CancelSignalFailed(redact_connection_error(&e.to_string()))
            })?;

        if !signaled {
            return Err(DriverError::CancelSignalFailed(
                "pg_cancel_backend returned false (insufficient privileges or backend exited)"
                    .into(),
            ));
        }

        Ok(CancelResult::signaled(
            &target.task_id,
            Some(format!("pg_cancel_backend signaled pid {}", target.pid)),
        ))
    }

    /// Polls `pg_stat_activity` on `control_pool` until the cancelled backend leaves `active` state
    /// so callers can upgrade `Signaled` -> `ConfirmedTerminated`.
    pub async fn confirm_backend_terminated(
        &self,
        lease: &ConnectionLease,
        target: &PgBackendTarget,
        timeout: Duration,
    ) -> Result<CancelResult, DriverError> {
        let (_, control_pool) = self.resolve_pools(lease)?;
        let deadline = Instant::now() + timeout;

        loop {
            let state: Option<Option<String>> =
                sqlx::query_scalar("SELECT state::text FROM pg_stat_activity WHERE pid = $1")
                    .bind(target.pid)
                    .fetch_optional(&control_pool)
                    .await
                    .map_err(|e| {
                        DriverError::CancelSignalFailed(redact_connection_error(&e.to_string()))
                    })?;

            match state {
                None => {
                    return Ok(CancelResult::confirmed_terminated(
                        &target.task_id,
                        Some("backend exited".into()),
                    ));
                }
                Some(Some(ref st)) if st != "active" => {
                    return Ok(CancelResult::confirmed_terminated(
                        &target.task_id,
                        Some(format!("backend state transitioned to '{st}'")),
                    ));
                }
                _ => {
                    if Instant::now() >= deadline {
                        return Ok(CancelResult::signaled(
                            &target.task_id,
                            Some("signal issued; server termination still pending".into()),
                        ));
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }
        }
    }
}

impl RivetDriver for PostgresDriver {
    fn kind(&self) -> EngineKind {
        EngineKind::Postgres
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
            unsigned_integer: false,
        }
    }

    fn connect(&self, cfg: DriverConnectionConfig) -> DriverFuture<'_, ConnectionLease> {
        Box::pin(async move {
            let uri = cfg.ephemeral_uri.clone().ok_or_else(|| {
                DriverError::InvalidRequest(
                    "PostgreSQL connect requires resolved credentials (ephemeral_uri)".into(),
                )
            })?;

            let query_pool = PgPoolOptions::new()
                .max_connections(4)
                .acquire_timeout(Duration::from_secs(8))
                .connect(&uri)
                .await
                .map_err(|e| {
                    DriverError::ConnectionFailed(redact_connection_error(&e.to_string()))
                })?;

            // Separate minimal control pool reserved exclusively for `pg_cancel_backend`
            let control_pool = PgPoolOptions::new()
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
                    PgPoolPair {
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
            let row = sqlx::query("SELECT version()")
                .fetch_one(&pool)
                .await
                .map_err(|e| {
                    DriverError::ConnectionFailed(redact_connection_error(&e.to_string()))
                })?;
            let version: String = row
                .try_get(0)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(PingInfo {
                latency_ms: t0.elapsed().as_millis() as u64,
                server_version: version,
            })
        })
    }

    fn schema_snapshot(&self, lease: ConnectionLease) -> DriverFuture<'_, SchemaSnapshot> {
        Box::pin(async move {
            let (pool, _) = self.resolve_pools(&lease)?;

            // 1. Fetch primary key columns for all user schemas
            let pk_rows = sqlx::query(
                "SELECT kcu.table_schema::text, kcu.table_name::text, kcu.column_name::text
                 FROM information_schema.table_constraints tc
                 JOIN information_schema.key_column_usage kcu
                   ON tc.constraint_name = kcu.constraint_name
                  AND tc.table_schema = kcu.table_schema
                 WHERE tc.constraint_type = 'PRIMARY KEY'
                   AND tc.table_schema NOT IN ('pg_catalog', 'information_schema')",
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

            // 2. Fetch all user tables & columns in deterministic order
            let col_rows = sqlx::query(
                "SELECT c.table_schema::text,
                        c.table_name::text,
                        c.column_name::text,
                        c.udt_name::text,
                        (c.is_nullable = 'YES') AS nullable
                 FROM information_schema.columns c
                 JOIN information_schema.tables t
                   ON c.table_schema = t.table_schema
                  AND c.table_name = t.table_name
                 WHERE t.table_type IN ('BASE TABLE', 'VIEW')
                   AND c.table_schema NOT IN ('pg_catalog', 'information_schema')
                 ORDER BY c.table_schema, c.table_name, c.ordinal_position",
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
                let nullable: bool = row
                    .try_get(4)
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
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

            let schema_hash = compute_stable_schema_hash(EngineKind::Postgres, &tables);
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

/// Lossless PostgreSQL `PgRow` column decoder into `ValueEnvelopeV2`.
/// Never transits `INT8` or `NUMERIC` through binary floats (`f64`).
pub fn pg_row_value_to_envelope_v2(
    row: &PgRow,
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
        "INT2" => {
            let v: i16 = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::Int64 {
                text: v.to_string(),
                signed: true,
            })
        }
        "INT4" => {
            let v: i32 = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::Int64 {
                text: v.to_string(),
                signed: true,
            })
        }
        "INT8" => {
            let v: i64 = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::Int64 {
                text: v.to_string(),
                signed: true,
            })
        }
        "NUMERIC" => {
            // PostgreSQL binary NUMERIC encodes base-10000 digits alongside an explicit 2-byte
            // display scale (`dscale`) and special sign flags (NaN/+Inf/-Inf). Applying `dscale`
            // removes base-10000 trailing padding zeros without losing any precision.
            let mut wire_dscale: Option<u16> = None;
            if raw.format() == sqlx::postgres::PgValueFormat::Binary {
                if let Ok(bytes) = raw.as_bytes() {
                    if bytes.len() >= 8 {
                        let sign = u16::from_be_bytes([bytes[4], bytes[5]]);
                        if sign == 0xC000 {
                            return Ok(ValueEnvelopeV2::Float64 {
                                text: "NaN".into(),
                                special: Some(FloatSpecial::NaN),
                                precision_unknown: false,
                            });
                        }
                        if sign == 0xD000 {
                            return Ok(ValueEnvelopeV2::Float64 {
                                text: "Infinity".into(),
                                special: Some(FloatSpecial::PositiveInfinity),
                                precision_unknown: false,
                            });
                        }
                        if sign == 0xF000 {
                            return Ok(ValueEnvelopeV2::Float64 {
                                text: "-Infinity".into(),
                                special: Some(FloatSpecial::NegativeInfinity),
                                precision_unknown: false,
                            });
                        }
                        wire_dscale = Some(u16::from_be_bytes([bytes[6], bytes[7]]) & 0x3FFF);
                    }
                }
            }
            let raw_dec: BigDecimal = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            let (final_dec, scale) = match wire_dscale {
                Some(ds) => (raw_dec.with_scale(i64::from(ds)), Some(ds)),
                None => {
                    let s = u16::try_from(raw_dec.fractional_digit_count().max(0)).ok();
                    (raw_dec, s)
                }
            };
            Ok(ValueEnvelopeV2::Decimal {
                text: final_dec.to_string(),
                precision: None,
                scale,
            })
        }
        "FLOAT4" => {
            let v: f32 = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(encode_pg_float(f64::from(v)))
        }
        "FLOAT8" => {
            let v: f64 = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(encode_pg_float(v))
        }
        "UUID" => {
            let v: Uuid = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::Uuid {
                text: v.to_string(),
            })
        }
        "TIMESTAMPTZ" => {
            let v: DateTime<FixedOffset> = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::Timestamp {
                text: v.to_rfc3339(),
                offset_minutes: Some(v.offset().local_minus_utc() / 60),
            })
        }
        "TIMESTAMP" => {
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
        "JSON" | "JSONB" => {
            // `serde_json` is compiled with `arbitrary_precision` so nested 38-digit decimals
            // and 19-digit integer IDs are preserved lexically without f64 degradation.
            let v: serde_json::Value = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::Json {
                text: v.to_string(),
                binary: type_name == "JSONB",
            })
        }
        "BYTEA" => {
            let bytes: Vec<u8> = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(encode_pg_blob(&bytes))
        }
        "BOOL" => {
            let b: bool = row
                .try_get(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(ValueEnvelopeV2::Text {
                text: if b { "true".into() } else { "false".into() },
            })
        }
        _ => {
            let s: String = row
                .try_get(idx)
                .map_err(|e| DriverError::UnsupportedValue(format!("{type_name}: {e}")))?;
            Ok(ValueEnvelopeV2::Text { text: s })
        }
    }
}

/// Decodes a raw JSON/JSONB text payload into `ValueEnvelopeV2::Json` while preserving
/// arbitrary-precision nested decimal and 64-bit integer literals without `f64` conversion.
pub fn decode_pg_json_lossless(
    raw_json: &str,
    binary: bool,
) -> Result<ValueEnvelopeV2, DriverError> {
    let v: serde_json::Value = serde_json::from_str(raw_json)
        .map_err(|e| DriverError::InvalidRequest(format!("invalid JSON payload: {e}")))?;
    Ok(ValueEnvelopeV2::Json {
        text: v.to_string(),
        binary,
    })
}

pub fn encode_pg_float(v: f64) -> ValueEnvelopeV2 {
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

/// Typed high-precision row bundle for Spike 2 / M2 PostgreSQL round-trip verification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PgRoundTripRecord {
    pub id: ValueEnvelopeV2,
    pub amount: ValueEnvelopeV2,
    pub doc: ValueEnvelopeV2,
    pub raw_bytes: ValueEnvelopeV2,
    pub created_at: ValueEnvelopeV2,
    pub trace_id: ValueEnvelopeV2,
    pub opt_note: ValueEnvelopeV2,
}

/// Encodes a PostgreSQL `BYTEA` slice into `ValueEnvelopeV2::Blob` with 32-byte hex preview.
pub fn encode_pg_blob(bytes: &[u8]) -> ValueEnvelopeV2 {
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

/// Validates and executes a full lossless PostgreSQL `BIGINT`, `NUMERIC(38,18)`, `JSONB`,
/// `BYTEA`, `TIMESTAMPTZ`, `UUID`, and `NULL` read & write-back round-trip inside a rolled-back transaction.
pub async fn run_pg_high_precision_round_trip(
    pool: &PgPool,
    initial: &PgRoundTripRecord,
    updated_amount: &str,
) -> Result<(PgRoundTripRecord, PgRoundTripRecord), DriverError> {
    let id_val = match &initial.id {
        ValueEnvelopeV2::Int64 { text, .. } => parse_int64_text(text)?,
        _ => return Err(DriverError::UnsupportedValue("expected Int64 id".into())),
    };
    let amt_val: BigDecimal = match &initial.amount {
        ValueEnvelopeV2::Decimal {
            text,
            precision,
            scale,
        } => bind_decimal(text, *precision, *scale)?,
        _ => {
            return Err(DriverError::UnsupportedValue(
                "expected Decimal amount".into(),
            ))
        }
    };
    let doc_val: serde_json::Value = match &initial.doc {
        ValueEnvelopeV2::Json { text, .. } => serde_json::from_str(text)
            .map_err(|e| DriverError::UnsupportedValue(format!("invalid json: {e}")))?,
        _ => return Err(DriverError::UnsupportedValue("expected Json doc".into())),
    };
    let ts_val: DateTime<FixedOffset> = match &initial.created_at {
        ValueEnvelopeV2::Timestamp { text, .. } => DateTime::parse_from_rfc3339(text)
            .map_err(|e| DriverError::UnsupportedValue(format!("invalid timestamp: {e}")))?,
        _ => {
            return Err(DriverError::UnsupportedValue(
                "expected Timestamp created_at".into(),
            ))
        }
    };
    let uuid_val: Uuid = match &initial.trace_id {
        ValueEnvelopeV2::Uuid { text } => Uuid::parse_str(text)
            .map_err(|e| DriverError::UnsupportedValue(format!("invalid uuid: {e}")))?,
        _ => {
            return Err(DriverError::UnsupportedValue(
                "expected Uuid trace_id".into(),
            ))
        }
    };
    let raw_bytes: Vec<u8> = (0u8..64u8).collect();
    let updated_dec = bind_decimal(updated_amount, Some(38), Some(18))?;

    let mut tx = pool
        .begin()
        .await
        .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

    sqlx::query(
        "CREATE TEMP TABLE rivet_spike2_probe (
            id BIGINT PRIMARY KEY,
            amount NUMERIC(38,18) NOT NULL,
            doc JSONB NOT NULL,
            raw_bytes BYTEA NOT NULL,
            created_at TIMESTAMPTZ NOT NULL,
            trace_id UUID NOT NULL,
            opt_note TEXT
        ) ON COMMIT DROP",
    )
    .execute(&mut *tx)
    .await
    .map_err(|e| DriverError::Internal(e.to_string()))?;

    sqlx::query(
        "INSERT INTO rivet_spike2_probe (id, amount, doc, raw_bytes, created_at, trace_id, opt_note)
         VALUES ($1, $2, $3, $4, $5, $6, NULL)",
    )
    .bind(id_val)
    .bind(&amt_val)
    .bind(&doc_val)
    .bind(&raw_bytes)
    .bind(ts_val)
    .bind(uuid_val)
    .execute(&mut *tx)
    .await
    .map_err(|e| DriverError::Internal(e.to_string()))?;

    let read_back = fetch_probe_record(&mut tx, id_val).await?;

    // Write back updated 38-digit BigDecimal without any binary float transit
    sqlx::query("UPDATE rivet_spike2_probe SET amount = $1 WHERE id = $2")
        .bind(&updated_dec)
        .bind(id_val)
        .execute(&mut *tx)
        .await
        .map_err(|e| DriverError::Internal(e.to_string()))?;

    let after_update = fetch_probe_record(&mut tx, id_val).await?;
    tx.rollback()
        .await
        .map_err(|e| DriverError::Internal(e.to_string()))?;

    Ok((read_back, after_update))
}

async fn fetch_probe_record(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    id_val: i64,
) -> Result<PgRoundTripRecord, DriverError> {
    let row = sqlx::query(
        "SELECT id, amount, doc, raw_bytes, created_at, trace_id, opt_note
         FROM rivet_spike2_probe WHERE id = $1",
    )
    .bind(id_val)
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| DriverError::Internal(e.to_string()))?;

    Ok(PgRoundTripRecord {
        id: pg_row_value_to_envelope_v2(&row, 0)?,
        amount: pg_row_value_to_envelope_v2(&row, 1)?,
        doc: pg_row_value_to_envelope_v2(&row, 2)?,
        raw_bytes: pg_row_value_to_envelope_v2(&row, 3)?,
        created_at: pg_row_value_to_envelope_v2(&row, 4)?,
        trace_id: pg_row_value_to_envelope_v2(&row, 5)?,
        opt_note: pg_row_value_to_envelope_v2(&row, 6)?,
    })
}

/// Non-secret PostgreSQL TLS configuration persisted in `rivet_meta.db`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PgTlsConfigRef {
    pub mode: String,
    pub ca_cert_path: Option<String>,
    pub client_cert_path: Option<String>,
    /// Keyring reference for client private key (`keyring://...`), never plaintext key material.
    pub client_key_ref: Option<String>,
}

/// Non-secret PostgreSQL SSH tunnel configuration persisted in `rivet_meta.db`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PgSshConfigRef {
    pub enabled: bool,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub username: Option<String>,
    pub private_key_ref: Option<String>,
    pub passphrase_ref: Option<String>,
    pub known_hosts_ref: Option<String>,
}

/// Persists a PostgreSQL connection safely:
/// 1. Checks Keyring health FIRST — blocks saving with `CREDENTIAL_STORE_UNAVAILABLE` if unavailable.
/// 2. Stores password / SSH private key / passphrase exclusively in `CredentialStore` (OS Keyring).
/// 3. Persists ONLY `keyring://...` refs and non-secret TLS/SSH metadata into `rivet_meta.db`.
#[allow(clippy::too_many_arguments)]
pub fn save_pg_connection_with_refs(
    meta: &MetaStore,
    keyring: &dyn CredentialStore,
    name: String,
    environment: Environment,
    host: String,
    port: u16,
    database: String,
    username: String,
    password: Option<SecretBytes>,
    tls: PgTlsConfigRef,
    mut ssh: PgSshConfigRef,
    ssh_private_key: Option<SecretBytes>,
    ssh_passphrase: Option<SecretBytes>,
    readonly_default: bool,
) -> Result<ConnectionRecord, ApiError> {
    // Keyring MUST be healthy before saving credentials or refs
    keyring.health_check().map_err(ApiError::from)?;

    let key_slug = format!("pg-{}", uuid::Uuid::new_v4());
    let credential_ref = if let Some(pwd) = password {
        let cref = CredentialRef::new(CredentialKind::DatabasePassword, &key_slug)
            .map_err(ApiError::from)?;
        keyring
            .put(CredentialKind::DatabasePassword, &cref, pwd)
            .map_err(ApiError::from)?;
        Some(cref.0)
    } else {
        None
    };

    if let Some(ssh_key) = ssh_private_key {
        let kref =
            CredentialRef::new(CredentialKind::SshPrivateKey, &key_slug).map_err(ApiError::from)?;
        keyring
            .put(CredentialKind::SshPrivateKey, &kref, ssh_key)
            .map_err(ApiError::from)?;
        ssh.private_key_ref = Some(kref.0);
    }

    if let Some(pass) = ssh_passphrase {
        let pref =
            CredentialRef::new(CredentialKind::SshPassphrase, &key_slug).map_err(ApiError::from)?;
        keyring
            .put(CredentialKind::SshPassphrase, &pref, pass)
            .map_err(ApiError::from)?;
        ssh.passphrase_ref = Some(pref.0);
    }

    let tls_config_json = serde_json::to_string(&tls)
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let ssh_config_json = serde_json::to_string(&ssh)
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;

    meta.insert_connection(NewConnectionRecord {
        name,
        engine: EngineKind::Postgres,
        environment,
        group_name: None,
        host: Some(host),
        port: Some(port),
        database_name: database,
        username: Some(username),
        credential_ref,
        tls_config_json,
        ssh_config_json,
        readonly_default,
    })
    .map_err(ApiError::from)
}
