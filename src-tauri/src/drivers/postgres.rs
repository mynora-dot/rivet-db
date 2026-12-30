use crate::api::connection::{validate_schema_identifier, CatalogDiscoveryResponse, TlsMode};
use crate::api::protocol_v1::{ApiError, ErrorCode, FloatSpecial, ValueEnvelopeV2};
use crate::api::schema::compute_full_schema_hash;
use crate::drivers::cancel::{
    compute_pg_backend_fingerprint, verify_pg_cancel_target, CancelResult, PgBackendTarget,
    PgObservedBackend,
};
use crate::drivers::error::{redact_connection_error, DriverError};
use crate::drivers::tunnel::{establish_tunnel, ActiveTunnel};
use crate::drivers::value::{bind_decimal, parse_int64_text};
use crate::drivers::{
    BackendIdentity, ColumnMeta, ConnectionGeneration, ConnectionLease, DriverCapabilities,
    DriverConnectionConfig, DriverFuture, EngineKind, ForeignKeyMeta, IndexMeta, PingInfo,
    QueryLease, RivetDriver, RoutineKind, RoutineMeta, SchemaObjectDetail, SchemaObjectKind,
    SchemaObjectListResponse, SchemaSnapshot, TableMeta, TriggerMeta, ViewMeta,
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
use sqlx::postgres::{PgConnectOptions, PgPoolOptions, PgRow, PgSslMode, Postgres};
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
    tunnel: Option<ActiveTunnel>,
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

    /// Returns a cloned `control_pool` handle for activity monitoring and safe backend cancellation.
    pub fn control_pool(&self, conn_id: &str) -> Option<PgPool> {
        self.pools
            .lock()
            .unwrap()
            .get(conn_id)
            .map(|p| p.control_pool.clone())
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
    /// Lists databases and user schemas on the live PostgreSQL connection.
    pub async fn discover_catalog(
        &self,
        lease: &ConnectionLease,
    ) -> Result<CatalogDiscoveryResponse, DriverError> {
        let (pool, _) = self.resolve_pools(lease)?;
        let current_database: Option<String> =
            sqlx::query_scalar("SELECT current_database()::text")
                .fetch_optional(&pool)
                .await
                .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;
        let current_schema: Option<String> = sqlx::query_scalar("SELECT current_schema()::text")
            .fetch_optional(&pool)
            .await
            .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?
            .flatten();
        let databases: Vec<String> = sqlx::query_scalar(
            "SELECT datname::text FROM pg_database WHERE datistemplate = false ORDER BY datname",
        )
        .fetch_all(&pool)
        .await
        .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;
        let schemas: Vec<String> = sqlx::query_scalar(
            "SELECT schema_name::text FROM information_schema.schemata
             WHERE schema_name NOT IN ('pg_catalog', 'information_schema')
               AND schema_name NOT LIKE 'pg_toast%'
               AND schema_name NOT LIKE 'pg_temp%'
             ORDER BY schema_name",
        )
        .fetch_all(&pool)
        .await
        .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;
        Ok(CatalogDiscoveryResponse {
            engine: EngineKind::Postgres,
            current_database,
            current_schema,
            databases,
            schemas,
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
                resp.tables = collect_pg_tables(&pool, filter_schema).await?;
            }
            SchemaObjectKind::View => {
                resp.views = collect_pg_views(&pool, filter_schema).await?;
            }
            SchemaObjectKind::Index => {
                resp.indexes = collect_pg_indexes(&pool, filter_schema).await?;
            }
            SchemaObjectKind::Trigger => {
                resp.triggers = collect_pg_triggers(&pool, filter_schema).await?;
            }
            SchemaObjectKind::Function => {
                resp.routines = collect_pg_routines(&pool, filter_schema)
                    .await?
                    .into_iter()
                    .filter(|r| r.kind == RoutineKind::Function)
                    .collect();
            }
            SchemaObjectKind::Procedure => {
                resp.routines = collect_pg_routines(&pool, filter_schema)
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
        match kind {
            SchemaObjectKind::Table => {
                let tables = collect_pg_tables(&pool, filter_schema).await?;
                let tbl = tables.into_iter().find(|t| t.name == name).ok_or_else(|| {
                    DriverError::InvalidRequest(format!("table '{name}' not found"))
                })?;
                let ddl = synthesize_pg_table_ddl(&tbl);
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
                let views = collect_pg_views(&pool, filter_schema).await?;
                let v = views.into_iter().find(|v| v.name == name).ok_or_else(|| {
                    DriverError::InvalidRequest(format!("view '{name}' not found"))
                })?;
                let kw = if v.is_materialized {
                    "MATERIALIZED VIEW"
                } else {
                    "VIEW"
                };
                let q = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
                let qual = match v.schema.as_deref() {
                    Some(sc) => format!("{}.{}", q(sc), q(&v.name)),
                    None => q(&v.name),
                };
                let body = v.definition_sql.clone().unwrap_or_default();
                let ddl = if body
                    .trim_start()
                    .to_ascii_uppercase()
                    .starts_with("CREATE ")
                {
                    body
                } else {
                    format!("CREATE {kw} {qual} AS\n{}", body.trim())
                };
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
                let indexes = collect_pg_indexes(&pool, filter_schema).await?;
                let idx = indexes
                    .into_iter()
                    .find(|i| {
                        i.name == name
                            && table_name.is_none_or(|t| t.is_empty() || i.table_name == t)
                    })
                    .ok_or_else(|| {
                        DriverError::InvalidRequest(format!("index '{name}' not found"))
                    })?;
                let ddl = idx.definition_sql.clone().unwrap_or_default();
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
                let triggers = collect_pg_triggers(&pool, filter_schema).await?;
                let tr = triggers
                    .into_iter()
                    .find(|t| {
                        t.name == name
                            && table_name.is_none_or(|tn| tn.is_empty() || t.table_name == tn)
                    })
                    .ok_or_else(|| {
                        DriverError::InvalidRequest(format!("trigger '{name}' not found"))
                    })?;
                let ddl = tr.definition_sql.clone().unwrap_or_default();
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
                let routines = collect_pg_routines(&pool, filter_schema).await?;
                let r = routines
                    .into_iter()
                    .find(|r| r.name == name && r.kind == want_kind)
                    .ok_or_else(|| {
                        DriverError::InvalidRequest(format!("routine '{name}' not found"))
                    })?;
                let ddl = r.definition_sql.clone().unwrap_or_default();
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

async fn collect_pg_schemas(pool: &PgPool) -> Result<Vec<String>, DriverError> {
    sqlx::query_scalar(
        "SELECT schema_name::text FROM information_schema.schemata
         WHERE schema_name NOT IN ('pg_catalog', 'information_schema')
           AND schema_name NOT LIKE 'pg_toast%'
           AND schema_name NOT LIKE 'pg_temp%'
         ORDER BY schema_name",
    )
    .fetch_all(pool)
    .await
    .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))
}

async fn collect_pg_tables(
    pool: &PgPool,
    filter_schema: Option<&str>,
) -> Result<Vec<TableMeta>, DriverError> {
    let pk_rows = sqlx::query(
        "SELECT kcu.table_schema::text, kcu.table_name::text, kcu.column_name::text
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
         WHERE tc.constraint_type = 'PRIMARY KEY'
           AND tc.table_schema NOT IN ('pg_catalog', 'information_schema')
           AND ($1::text IS NULL OR tc.table_schema = $1)",
    )
    .bind(filter_schema)
    .fetch_all(pool)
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

    let fk_rows = sqlx::query(
        "SELECT kcu.table_schema::text, kcu.table_name::text, kcu.column_name::text,
                ccu.table_name::text, ccu.column_name::text,
                rc.update_rule::text, rc.delete_rule::text, kcu.ordinal_position::bigint
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
         JOIN information_schema.referential_constraints rc
           ON tc.constraint_name = rc.constraint_name
          AND tc.table_schema = rc.constraint_schema
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
          AND ccu.constraint_schema = tc.table_schema
         WHERE tc.constraint_type = 'FOREIGN KEY'
           AND tc.table_schema NOT IN ('pg_catalog', 'information_schema')
           AND ($1::text IS NULL OR tc.table_schema = $1)
         ORDER BY kcu.table_schema, kcu.table_name, kcu.ordinal_position",
    )
    .bind(filter_schema)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    let mut fks_by_table: HashMap<(String, String), Vec<ForeignKeyMeta>> = HashMap::new();
    for row in fk_rows {
        let s: String = match row.try_get(0) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let t: String = match row.try_get(1) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let fc: String = match row.try_get(2) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let tt: String = match row.try_get(3) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let tc: String = match row.try_get(4) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let upd: Option<String> = row.try_get(5).ok();
        let del: Option<String> = row.try_get(6).ok();
        let ord: i64 = row.try_get(7).unwrap_or(0);
        fks_by_table
            .entry((s, t))
            .or_default()
            .push(ForeignKeyMeta {
                from_column: fc,
                to_table: tt,
                to_column: tc,
                constraint_id: None,
                seq: ord,
                on_update: upd.filter(|x| x != "NO ACTION"),
                on_delete: del.filter(|x| x != "NO ACTION"),
            });
    }

    #[derive(Default)]
    struct PgTableStats {
        row_count_estimate: Option<u64>,
        data_length_bytes: Option<u64>,
        engine: Option<String>,
        comment: Option<String>,
    }

    let mut stats_by_table: BTreeMap<(String, String), PgTableStats> = BTreeMap::new();
    let pg_stat_rows = sqlx::query(
        "SELECT n.nspname::text,
                c.relname::text,
                COALESCE(s.n_live_tup, GREATEST(c.reltuples::bigint, 0)) AS est_rows,
                pg_relation_size(c.oid) AS data_bytes,
                am.amname::text AS access_method,
                obj_description(c.oid, 'pg_class')::text AS table_comment
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
         LEFT JOIN pg_am am ON am.oid = c.relam
         WHERE c.relkind IN ('r', 'p')
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND ($1::text IS NULL OR n.nspname = $1)",
    )
    .bind(filter_schema)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    for row in pg_stat_rows {
        let (Ok(s), Ok(t)) = (row.try_get::<String, _>(0), row.try_get::<String, _>(1)) else {
            continue;
        };
        let row_count_estimate = row
            .try_get::<Option<i64>, _>(2)
            .ok()
            .flatten()
            .and_then(|v| u64::try_from(v).ok());
        let data_length_bytes = row
            .try_get::<Option<i64>, _>(3)
            .ok()
            .flatten()
            .and_then(|v| u64::try_from(v).ok());
        let engine = row
            .try_get::<Option<String>, _>(4)
            .ok()
            .flatten()
            .filter(|v| !v.trim().is_empty());
        let comment = row
            .try_get::<Option<String>, _>(5)
            .ok()
            .flatten()
            .filter(|v| !v.trim().is_empty());
        stats_by_table.insert(
            (s, t),
            PgTableStats {
                row_count_estimate,
                data_length_bytes,
                engine,
                comment,
            },
        );
    }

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
         WHERE t.table_type = 'BASE TABLE'
           AND c.table_schema NOT IN ('pg_catalog', 'information_schema')
           AND ($1::text IS NULL OR c.table_schema = $1)
         ORDER BY c.table_schema, c.table_name, c.ordinal_position",
    )
    .bind(filter_schema)
    .fetch_all(pool)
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
                update_time: None,
                comment: stats.comment,
            }
        })
        .collect())
}

async fn collect_pg_views(
    pool: &PgPool,
    filter_schema: Option<&str>,
) -> Result<Vec<ViewMeta>, DriverError> {
    let view_rows = sqlx::query(
        "SELECT table_schema::text, table_name::text, view_definition::text, false AS is_mat
         FROM information_schema.views
         WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
           AND ($1::text IS NULL OR table_schema = $1)
         UNION ALL
         SELECT schemaname::text, matviewname::text, definition::text, true AS is_mat
         FROM pg_matviews
         WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
           AND ($1::text IS NULL OR schemaname = $1)
         ORDER BY 1, 2",
    )
    .bind(filter_schema)
    .fetch_all(pool)
    .await
    .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

    let col_rows = sqlx::query(
        "SELECT n.nspname::text,
                c.relname::text,
                a.attname::text,
                pg_catalog.format_type(a.atttypid, a.atttypmod)::text,
                NOT a.attnotnull
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
         WHERE c.relkind IN ('v', 'm')
           AND a.attnum > 0
           AND NOT a.attisdropped
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND ($1::text IS NULL OR n.nspname = $1)
         ORDER BY n.nspname, c.relname, a.attnum",
    )
    .bind(filter_schema)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    let mut cols_by_view: HashMap<(String, String), Vec<ColumnMeta>> = HashMap::new();
    for crow in col_rows {
        let Ok(schema) = crow.try_get::<String, _>(0) else {
            continue;
        };
        let Ok(view_name) = crow.try_get::<String, _>(1) else {
            continue;
        };
        let Ok(col_name) = crow.try_get::<String, _>(2) else {
            continue;
        };
        let Ok(data_type) = crow.try_get::<String, _>(3) else {
            continue;
        };
        let nullable: bool = crow.try_get::<bool, _>(4).unwrap_or(true);
        cols_by_view
            .entry((schema, view_name))
            .or_default()
            .push(ColumnMeta {
                name: col_name,
                data_type,
                nullable,
                is_primary_key: false,
            });
    }

    let mut out = Vec::with_capacity(view_rows.len());
    for row in view_rows {
        let schema: String = row
            .try_get(0)
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let name: String = row
            .try_get(1)
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let def: Option<String> = row.try_get(2).ok();
        let is_materialized: bool = row.try_get(3).unwrap_or(false);
        let columns = cols_by_view
            .remove(&(schema.clone(), name.clone()))
            .unwrap_or_default();
        out.push(ViewMeta {
            schema: Some(schema),
            name,
            columns,
            definition_sql: def,
            is_materialized,
        });
    }
    Ok(out)
}

async fn collect_pg_indexes(
    pool: &PgPool,
    filter_schema: Option<&str>,
) -> Result<Vec<IndexMeta>, DriverError> {
    let rows = sqlx::query(
        "SELECT n.nspname::text,
                c.relname::text AS index_name,
                t.relname::text AS table_name,
                i.indisunique,
                i.indisprimary,
                am.amname::text AS method,
                pg_get_indexdef(i.indexrelid)::text AS index_def
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_am am ON am.oid = c.relam
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND n.nspname NOT LIKE 'pg_toast%'
           AND ($1::text IS NULL OR n.nspname = $1)
         ORDER BY n.nspname, t.relname, c.relname",
    )
    .bind(filter_schema)
    .fetch_all(pool)
    .await
    .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let schema: String = row
            .try_get(0)
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let name: String = row
            .try_get(1)
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let table_name: String = row
            .try_get(2)
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let unique: bool = row.try_get(3).unwrap_or(false);
        let is_primary: bool = row.try_get(4).unwrap_or(false);
        let method: Option<String> = row.try_get(5).ok();
        let definition_sql: Option<String> = row.try_get(6).ok();
        out.push(IndexMeta {
            schema: Some(schema),
            name,
            table_name,
            columns: Vec::new(),
            unique,
            is_primary,
            method,
            definition_sql,
        });
    }
    Ok(out)
}

async fn collect_pg_triggers(
    pool: &PgPool,
    filter_schema: Option<&str>,
) -> Result<Vec<TriggerMeta>, DriverError> {
    let rows = sqlx::query(
        "SELECT n.nspname::text,
                tr.tgname::text,
                tbl.relname::text,
                pg_get_triggerdef(tr.oid, true)::text
         FROM pg_trigger tr
         JOIN pg_class tbl ON tbl.oid = tr.tgrelid
         JOIN pg_namespace n ON n.oid = tbl.relnamespace
         WHERE NOT tr.tgisinternal
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND ($1::text IS NULL OR n.nspname = $1)
         ORDER BY n.nspname, tbl.relname, tr.tgname",
    )
    .bind(filter_schema)
    .fetch_all(pool)
    .await
    .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let schema: String = row
            .try_get(0)
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let name: String = row
            .try_get(1)
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let table_name: String = row
            .try_get(2)
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let definition_sql: Option<String> = row.try_get(3).ok();
        let upper = definition_sql.as_deref().unwrap_or("").to_ascii_uppercase();
        let timing = if upper.contains(" INSTEAD OF ") {
            Some("INSTEAD OF".into())
        } else if upper.contains(" BEFORE ") {
            Some("BEFORE".into())
        } else if upper.contains(" AFTER ") {
            Some("AFTER".into())
        } else {
            None
        };
        let mut events = Vec::new();
        for ev in ["INSERT", "UPDATE", "DELETE", "TRUNCATE"] {
            if upper.contains(&format!(" {ev} ")) {
                events.push(ev.to_string());
            }
        }
        out.push(TriggerMeta {
            schema: Some(schema),
            name,
            table_name,
            timing,
            events,
            definition_sql,
        });
    }
    Ok(out)
}

async fn collect_pg_routines(
    pool: &PgPool,
    filter_schema: Option<&str>,
) -> Result<Vec<RoutineMeta>, DriverError> {
    let rows = sqlx::query(
        "SELECT n.nspname::text,
                p.proname::text,
                p.prokind::text,
                l.lanname::text,
                pg_get_function_result(p.oid)::text,
                pg_get_function_identity_arguments(p.oid)::text,
                CASE WHEN l.lanname = 'internal' THEN NULL ELSE pg_get_functiondef(p.oid)::text END
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         JOIN pg_language l ON l.oid = p.prolang
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND n.nspname NOT LIKE 'pg_toast%'
           AND p.prokind IN ('f', 'p')
           AND ($1::text IS NULL OR n.nspname = $1)
         ORDER BY n.nspname, p.proname",
    )
    .bind(filter_schema)
    .fetch_all(pool)
    .await
    .map_err(|e| DriverError::Internal(redact_connection_error(&e.to_string())))?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let schema: String = row
            .try_get(0)
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let name: String = row
            .try_get(1)
            .map_err(|e| DriverError::Internal(e.to_string()))?;
        let prokind: String = row.try_get(2).unwrap_or_else(|_| "f".into());
        let language: Option<String> = row.try_get(3).ok();
        let return_type: Option<String> = row.try_get(4).ok();
        let arguments: Option<String> = row.try_get(5).ok();
        let definition_sql: Option<String> = row.try_get(6).ok();
        out.push(RoutineMeta {
            schema: Some(schema),
            name,
            kind: if prokind == "p" {
                RoutineKind::Procedure
            } else {
                RoutineKind::Function
            },
            language,
            return_type,
            arguments,
            definition_sql,
        });
    }
    Ok(out)
}

fn synthesize_pg_table_ddl(tbl: &TableMeta) -> String {
    let q = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
    let qual = match tbl.schema.as_deref() {
        Some(sc) => format!("{}.{}", q(sc), q(&tbl.name)),
        None => q(&tbl.name),
    };
    let pks: Vec<String> = tbl
        .columns
        .iter()
        .filter(|c| c.is_primary_key)
        .map(|c| q(&c.name))
        .collect();
    let mut lines: Vec<String> = tbl
        .columns
        .iter()
        .map(|c| {
            let mut s = format!("  {} {}", q(&c.name), c.data_type);
            if !c.nullable {
                s.push_str(" NOT NULL");
            }
            s
        })
        .collect();
    if !pks.is_empty() {
        lines.push(format!("  PRIMARY KEY ({})", pks.join(", ")));
    }
    format!("CREATE TABLE {qual} (\n{}\n);", lines.join(",\n"))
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
            let use_options = has_custom_tls
                || needs_tunnel
                || cfg.default_schema.is_some()
                || cfg.ephemeral_uri.is_none();

            let (query_pool, control_pool, tunnel) = if !use_options {
                let uri = cfg.ephemeral_uri.clone().ok_or_else(|| {
                    DriverError::InvalidRequest(
                        "PostgreSQL connect requires resolved credentials (ephemeral_uri)".into(),
                    )
                })?;
                let qp = PgPoolOptions::new()
                    .max_connections(4)
                    .acquire_timeout(Duration::from_secs(8))
                    .connect(&uri)
                    .await
                    .map_err(|e| {
                        DriverError::ConnectionFailed(redact_connection_error(&e.to_string()))
                    })?;
                let cp = PgPoolOptions::new()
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
                        DriverError::InvalidRequest(
                            "host is required for PostgreSQL connections".into(),
                        )
                    })?;
                let target_port = cfg.port.unwrap_or(5432);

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
                    TlsMode::Disable if cfg.tls.enabled => PgSslMode::Require,
                    TlsMode::Disable => PgSslMode::Disable,
                    TlsMode::Prefer => PgSslMode::Prefer,
                    TlsMode::Require => PgSslMode::Require,
                    TlsMode::VerifyCa => PgSslMode::VerifyCa,
                    TlsMode::VerifyFull => PgSslMode::VerifyFull,
                };

                let pg_database = if cfg.database.trim().is_empty() {
                    "postgres"
                } else {
                    cfg.database.trim()
                };
                let mut opts = PgConnectOptions::new()
                    .host(dial_host)
                    .port(dial_port)
                    .database(pg_database)
                    .ssl_mode(ssl_mode);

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
                        opts = opts.ssl_root_cert(ca.trim());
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
                if let Some(ref schema) = cfg.default_schema {
                    let trimmed = schema.trim();
                    if !trimmed.is_empty() {
                        let valid_schema = validate_schema_identifier(trimmed)
                            .map_err(|e| DriverError::InvalidRequest(e.message))?;
                        opts = opts.options([("search_path", valid_schema)]);
                    }
                }

                let qp = PgPoolOptions::new()
                    .max_connections(4)
                    .acquire_timeout(Duration::from_secs(8))
                    .connect_with(opts.clone())
                    .await
                    .map_err(|e| {
                        DriverError::ConnectionFailed(redact_connection_error(&e.to_string()))
                    })?;
                let cp = PgPoolOptions::new()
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
                    PgPoolPair {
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
            let schemas = collect_pg_schemas(&pool).await.unwrap_or_default();
            let tables = collect_pg_tables(&pool, None).await?;
            let views = collect_pg_views(&pool, None).await.unwrap_or_default();
            let indexes = collect_pg_indexes(&pool, None).await.unwrap_or_default();
            let triggers = collect_pg_triggers(&pool, None).await.unwrap_or_default();
            let routines = collect_pg_routines(&pool, None).await.unwrap_or_default();
            let schema_hash = compute_full_schema_hash(
                EngineKind::Postgres,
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
                schemas,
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
        default_schema: None,
        favorite: false,
        sort_order: 0,
        host: Some(host),
        port: Some(port),
        database_name: database,
        username: Some(username),
        credential_ref,
        tls_config_json,
        ssh_config_json,
        proxy_config_json: "{}".into(),
        readonly_default,
    })
    .map_err(ApiError::from)
}
