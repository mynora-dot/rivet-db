use super::write_limit::{WriteLimit, WritePrompt};
use super::write_outcome;
use crate::api::protocol_v1::{ApiError, ErrorCode, ValueEnvelopeV2};
use crate::drivers::lease::ConnectionRegistry;
use crate::drivers::mysql::mysql_row_value_to_envelope_v2;
use crate::drivers::postgres::pg_row_value_to_envelope_v2;
use crate::drivers::sqlite::collect_sqlite_declared_types_for_sql;
use crate::drivers::{ColumnMeta, ConnectionGeneration, ConnectionLease, EngineDriver, EngineKind};
use crate::security::audit::{
    hash_audit_field, AuditAction, AuditRecordInput, AuditSink, AuditStatus,
};
use crate::security::capability::{CapabilityScope, CapabilityStore};
use crate::security::masking::{
    DefaultMaskingPolicy, MaskAction, MaskingContext, MaskingPolicy, OwnedRow,
};
use crate::security::sql_guard::{
    DefaultSqlGuard, SqlDialect, SqlExecutionMode, SqlGuard, SqlGuardRequest, StatementKind,
};
use crate::sqlite::value_ref_to_envelope_v2;
use crate::storage::audit_store::SqliteAuditStore;
use chrono::Utc;
use futures_util::{StreamExt, TryStreamExt};
use rusqlite::{Connection, InterruptHandle};
use serde::{Deserialize, Serialize};
use sqlx::{Column, Executor, Row, TypeInfo};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{State, WebviewWindow};
use uuid::Uuid;

const TX_SELECT_ROW_LIMIT: usize = 2_000;

type TxReadResult = Result<(Vec<ColumnMeta>, Vec<Vec<ValueEnvelopeV2>>, bool), ApiError>;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct TxSessionKey {
    conn_id: String,
    generation: u64,
    owner_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlTxStatusResponse {
    pub active: bool,
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub started_at: Option<String>,
    pub statement_count: u64,
    pub savepoints: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlTxBaseRequest {
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    #[serde(default)]
    pub write_capability: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlTxRollbackRequest {
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    #[serde(default)]
    pub savepoint: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SavepointAction {
    Create,
    Release,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlTxSavepointRequest {
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub name: String,
    pub action: SavepointAction,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlTxExecRequest {
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub sql: String,
    #[serde(default)]
    pub write_capability: Option<String>,
    #[serde(default)]
    pub confirmed_target_name: Option<String>,
    #[serde(default)]
    pub row_limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlTxExecResponse {
    pub statement_kind: StatementKind,
    pub is_write: bool,
    pub is_ddl: bool,
    pub elapsed_ms: u64,
    pub rows_affected: u64,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<ValueEnvelopeV2>>,
    pub truncated: bool,
    pub audit_id: Option<String>,
    pub message: String,
    pub tx_status: SqlTxStatusResponse,
}

enum SqliteWorkerCmd {
    ExecRead {
        sql: String,
        row_limit: usize,
        reply: mpsc::Sender<TxReadResult>,
    },
    ExecWrite {
        sql: String,
        reply: mpsc::Sender<Result<u64, ApiError>>,
    },
    ExecBatch {
        sql: String,
        reply: mpsc::Sender<Result<(), ApiError>>,
    },
    Commit {
        reply: mpsc::Sender<Result<(), ApiError>>,
    },
    Rollback {
        reply: mpsc::Sender<Result<(), ApiError>>,
    },
}

struct SqliteTxHandle {
    tx: mpsc::Sender<SqliteWorkerCmd>,
    interrupt: InterruptHandle,
}

impl SqliteTxHandle {
    fn open(db_path: PathBuf) -> Result<Self, ApiError> {
        let (cmd_tx, cmd_rx) = mpsc::channel::<SqliteWorkerCmd>();
        let (init_tx, init_rx) = mpsc::channel::<Result<InterruptHandle, ApiError>>();

        thread::Builder::new()
            .name("rivet-sqlite-tx".into())
            .spawn(move || {
                let conn = match Connection::open(&db_path) {
                    Ok(c) => c,
                    Err(e) => {
                        let _ = init_tx.send(Err(ApiError::new(
                            ErrorCode::ConnectionFailed,
                            format!("failed to open SQLite DB for transaction: {e}"),
                        )));
                        return;
                    }
                };
                if let Err(e) = conn.busy_timeout(Duration::from_secs(5)) {
                    let _ = init_tx.send(Err(ApiError::new(ErrorCode::Internal, e.to_string())));
                    return;
                }
                if let Err(e) = conn.execute_batch("BEGIN IMMEDIATE") {
                    let _ = init_tx.send(Err(ApiError::new(
                        ErrorCode::ConnectionFailed,
                        format!("failed to begin SQLite transaction: {e}"),
                    )));
                    return;
                }
                let interrupt = conn.get_interrupt_handle();
                if init_tx.send(Ok(interrupt)).is_err() {
                    let _ = conn.execute_batch("ROLLBACK");
                    return;
                }

                let mut active = true;
                while let Ok(cmd) = cmd_rx.recv() {
                    match cmd {
                        SqliteWorkerCmd::ExecRead {
                            sql,
                            row_limit,
                            reply,
                        } => {
                            let res = (|| -> TxReadResult {
                                let decl_by_col =
                                    collect_sqlite_declared_types_for_sql(&conn, &sql);
                                let mut stmt = conn.prepare(&sql).map_err(|e| {
                                    ApiError::new(
                                        ErrorCode::InvalidSql,
                                        format!("SQLite query failed: {e}"),
                                    )
                                })?;
                                let col_count = stmt.column_count();
                                let columns: Vec<ColumnMeta> = (0..col_count)
                                    .map(|idx| {
                                        let name =
                                            stmt.column_name(idx).unwrap_or("col").to_string();
                                        let decl = decl_by_col.get(&name).cloned();
                                        ColumnMeta {
                                            name,
                                            data_type: decl.unwrap_or_else(|| "TEXT".into()),
                                            nullable: true,
                                            is_primary_key: false,
                                        }
                                    })
                                    .collect();
                                let col_decls: Vec<Option<String>> = columns
                                    .iter()
                                    .map(|c| decl_by_col.get(&c.name).cloned())
                                    .collect();

                                let mut rows_iter = stmt.query([]).map_err(|e| {
                                    ApiError::new(
                                        ErrorCode::InvalidSql,
                                        format!("SQLite query failed: {e}"),
                                    )
                                })?;
                                let mut rows = Vec::new();
                                let mut truncated = false;
                                while let Some(row) = rows_iter.next().map_err(|e| {
                                    ApiError::new(
                                        ErrorCode::InvalidSql,
                                        format!("SQLite row fetch failed: {e}"),
                                    )
                                })? {
                                    if rows.len() >= row_limit {
                                        truncated = true;
                                        break;
                                    }
                                    let mut cells = Vec::with_capacity(col_decls.len());
                                    for (idx, decl) in col_decls.iter().enumerate() {
                                        let vr = row.get_ref(idx).map_err(|e| {
                                            ApiError::new(ErrorCode::Internal, e.to_string())
                                        })?;
                                        cells.push(value_ref_to_envelope_v2(vr, decl.as_deref()));
                                    }
                                    rows.push(cells);
                                }
                                Ok((columns, rows, truncated))
                            })();
                            let _ = reply.send(res);
                        }
                        SqliteWorkerCmd::ExecWrite { sql, reply } => {
                            let res = conn.execute(&sql, []).map(|n| n as u64).map_err(|e| {
                                ApiError::new(
                                    ErrorCode::InvalidSql,
                                    format!("SQLite statement failed inside transaction: {e}"),
                                )
                            });
                            let _ = reply.send(res);
                        }
                        SqliteWorkerCmd::ExecBatch { sql, reply } => {
                            let res = conn.execute_batch(&sql).map_err(|e| {
                                ApiError::new(
                                    ErrorCode::InvalidSql,
                                    format!("SQLite transaction control failed: {e}"),
                                )
                            });
                            let _ = reply.send(res);
                        }
                        SqliteWorkerCmd::Commit { reply } => {
                            let res = conn.execute_batch("COMMIT").map_err(|e| {
                                ApiError::new(
                                    ErrorCode::Internal,
                                    format!("SQLite COMMIT failed: {e}"),
                                )
                            });
                            if res.is_ok() {
                                active = false;
                            }
                            let _ = reply.send(res);
                            if !active {
                                break;
                            }
                        }
                        SqliteWorkerCmd::Rollback { reply } => {
                            let res = conn.execute_batch("ROLLBACK").map_err(|e| {
                                ApiError::new(
                                    ErrorCode::Internal,
                                    format!("SQLite ROLLBACK failed: {e}"),
                                )
                            });
                            active = false;
                            let _ = reply.send(res);
                            break;
                        }
                    }
                }
                if active {
                    let _ = conn.execute_batch("ROLLBACK");
                }
            })
            .map_err(|e| {
                ApiError::new(
                    ErrorCode::Internal,
                    format!("failed to spawn tx worker: {e}"),
                )
            })?;

        let interrupt = init_rx.recv().map_err(|_| {
            ApiError::new(ErrorCode::Internal, "SQLite transaction worker exited")
        })??;

        Ok(Self {
            tx: cmd_tx,
            interrupt,
        })
    }

    fn rollback_confirmed(&self) -> bool {
        self.interrupt.interrupt();
        let (reply_tx, reply_rx) = mpsc::channel();
        if self
            .tx
            .send(SqliteWorkerCmd::Rollback { reply: reply_tx })
            .is_ok()
        {
            return matches!(reply_rx.recv_timeout(Duration::from_secs(2)), Ok(Ok(())));
        }
        false
    }
}

enum TxBackendSession {
    Sqlite(SqliteTxHandle),
    Postgres(Arc<tokio::sync::Mutex<sqlx::pool::PoolConnection<sqlx::Postgres>>>),
    Mysql(Arc<tokio::sync::Mutex<sqlx::pool::PoolConnection<sqlx::MySql>>>),
}

struct ActiveTxSession {
    window_label: String,
    engine: EngineKind,
    started_at: String,
    statement_count: u64,
    savepoints: Vec<String>,
    backend: TxBackendSession,
    // Serialize each SQL operation with its audit bookkeeping and transaction controls.
    operation: Arc<tokio::sync::Mutex<()>>,
    transaction_id: String,
    pending: Vec<(Arc<dyn AuditSink>, String, u64)>,
    boundaries: Vec<usize>,
}

/// Manages explicit user-controlled database transactions bound to `(conn_id, generation, owner_id)`.
/// Automatically rolls back and releases connections when a connection is revoked, closed,
/// reconnected, or when the owning window closes.
#[derive(Default)]
pub struct SqlTransactionManager {
    sessions: Mutex<HashMap<TxSessionKey, Arc<Mutex<ActiveTxSession>>>>,
}

fn validate_savepoint_name(name: &str) -> Result<String, ApiError> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "savepoint name must be 1..=64 ASCII identifier characters",
        ));
    }
    let mut chars = trimmed.chars();
    let first = chars.next().unwrap();
    if !(first.is_ascii_alphabetic() || first == '_')
        || !chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "savepoint name must match [A-Za-z_][A-Za-z0-9_]*",
        ));
    }
    Ok(trimmed.to_string())
}

impl SqlTransactionManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn status(&self, conn_id: &str, generation: u64, owner_id: &str) -> SqlTxStatusResponse {
        let key = TxSessionKey {
            conn_id: conn_id.to_string(),
            generation,
            owner_id: owner_id.to_string(),
        };
        let guard = self.sessions.lock().unwrap();
        if let Some(session_arc) = guard.get(&key) {
            let s = session_arc.lock().unwrap();
            SqlTxStatusResponse {
                active: true,
                conn_id: key.conn_id,
                generation: key.generation,
                owner_id: key.owner_id,
                started_at: Some(s.started_at.clone()),
                statement_count: s.statement_count,
                savepoints: s.savepoints.clone(),
            }
        } else {
            SqlTxStatusResponse {
                active: false,
                conn_id: key.conn_id,
                generation: key.generation,
                owner_id: key.owner_id,
                started_at: None,
                statement_count: 0,
                savepoints: Vec::new(),
            }
        }
    }

    /// Lists all open explicit SQL transactions (optionally filtered by `conn_id`) for Activity Monitor.
    pub fn list_active_transactions(&self, conn_id: Option<&str>) -> Vec<SqlTxStatusResponse> {
        let guard = self.sessions.lock().unwrap();
        let mut out = Vec::new();
        for (key, sess_arc) in guard.iter() {
            if let Some(cid) = conn_id {
                if key.conn_id != cid {
                    continue;
                }
            }
            if let Ok(s) = sess_arc.lock() {
                out.push(SqlTxStatusResponse {
                    active: true,
                    conn_id: key.conn_id.clone(),
                    generation: key.generation,
                    owner_id: key.owner_id.clone(),
                    started_at: Some(s.started_at.clone()),
                    statement_count: s.statement_count,
                    savepoints: s.savepoints.clone(),
                });
            }
        }
        out
    }

    /// Immediately rolls back and removes all open transactions for a revoked connection/generation.
    pub fn rollback_connection(&self, conn_id: &str, generation: Option<u64>) -> usize {
        let removed: Vec<Arc<Mutex<ActiveTxSession>>> = {
            let mut guard = self.sessions.lock().unwrap();
            let keys: Vec<TxSessionKey> = guard
                .keys()
                .filter(|k| {
                    k.conn_id == conn_id && generation.map(|g| k.generation == g).unwrap_or(true)
                })
                .cloned()
                .collect();
            keys.into_iter().filter_map(|k| guard.remove(&k)).collect()
        };
        let count = removed.len();
        for sess_arc in removed {
            cleanup_session_rollback(sess_arc);
        }
        count
    }

    /// Immediately rolls back and removes all open transactions owned by a closing window.
    pub fn rollback_window(&self, window_label: &str) -> usize {
        let removed: Vec<Arc<Mutex<ActiveTxSession>>> = {
            let mut guard = self.sessions.lock().unwrap();
            let keys: Vec<TxSessionKey> = guard
                .iter()
                .filter(|(_, s)| s.lock().unwrap().window_label == window_label)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| guard.remove(&k)).collect()
        };
        let count = removed.len();
        for sess_arc in removed {
            cleanup_session_rollback(sess_arc);
        }
        count
    }

    async fn acquire(
        &self,
        key: &TxSessionKey,
    ) -> Result<
        (
            Arc<Mutex<ActiveTxSession>>,
            tokio::sync::OwnedMutexGuard<()>,
        ),
        ApiError,
    > {
        let inactive = || ApiError::new(ErrorCode::InvalidRequest, "no active transaction");
        let session = self
            .sessions
            .lock()
            .unwrap()
            .get(key)
            .cloned()
            .ok_or_else(inactive)?;
        let op = session.lock().unwrap().operation.clone();
        let guard = op.lock_owned().await;
        if !self
            .sessions
            .lock()
            .unwrap()
            .get(key)
            .is_some_and(|current| Arc::ptr_eq(current, &session))
        {
            return Err(inactive());
        }
        Ok((session, guard))
    }

    pub async fn begin(
        &self,
        window_label: &str,
        registry: &ConnectionRegistry,
        capabilities: &dyn CapabilityStore,
        request: SqlTxBaseRequest,
    ) -> Result<SqlTxStatusResponse, ApiError> {
        let lease = ConnectionLease {
            conn_id: request.conn_id.clone(),
            generation: ConnectionGeneration(request.generation),
        };
        let cfg = registry.get_config(&lease.conn_id)?;
        let driver = registry.driver_for_lease(&lease)?;

        if cfg.read_only {
            let token = request.write_capability.as_deref().ok_or_else(|| {
                ApiError::new(
                    ErrorCode::Forbidden,
                    "opening an explicit transaction on a read-only/PROD connection requires an active WriteCapability",
                )
            })?;
            capabilities
                .verify_token(
                    token,
                    &lease,
                    &request.owner_id,
                    window_label,
                    CapabilityScope {
                        sql_write: true,
                        ..Default::default()
                    },
                )
                .map_err(ApiError::from)?;
        }

        let key = TxSessionKey {
            conn_id: request.conn_id.clone(),
            generation: request.generation,
            owner_id: request.owner_id.clone(),
        };
        if self.sessions.lock().unwrap().contains_key(&key) {
            return Ok(self.status(&key.conn_id, key.generation, &key.owner_id));
        }

        let backend = match driver.as_ref() {
            EngineDriver::Sqlite(_) => {
                let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
                let handle = tokio::task::spawn_blocking(move || SqliteTxHandle::open(db_path))
                    .await
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))??;
                TxBackendSession::Sqlite(handle)
            }
            EngineDriver::Postgres(pg) => {
                let pool = pg.query_pool(&lease.conn_id).ok_or_else(|| {
                    ApiError::new(
                        ErrorCode::ConnectionClosed,
                        format!("PostgreSQL pool closed for '{}'", lease.conn_id),
                    )
                })?;
                let mut conn = pool
                    .acquire()
                    .await
                    .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
                conn.close_on_drop();
                (&mut *conn)
                    .execute("BEGIN")
                    .await
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
                TxBackendSession::Postgres(Arc::new(tokio::sync::Mutex::new(conn)))
            }
            EngineDriver::Mysql(my) => {
                let pool = my.query_pool(&lease.conn_id).ok_or_else(|| {
                    ApiError::new(
                        ErrorCode::ConnectionClosed,
                        format!("MySQL pool closed for '{}'", lease.conn_id),
                    )
                })?;
                let mut conn = pool
                    .acquire()
                    .await
                    .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
                conn.close_on_drop();
                (&mut *conn)
                    .execute("START TRANSACTION")
                    .await
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
                TxBackendSession::Mysql(Arc::new(tokio::sync::Mutex::new(conn)))
            }
        };

        let started_at = Utc::now().to_rfc3339();
        let session = ActiveTxSession {
            window_label: window_label.to_string(),
            engine: cfg.engine,
            started_at: started_at.clone(),
            statement_count: 0,
            savepoints: Vec::new(),
            backend,
            operation: Arc::default(),
            transaction_id: Uuid::new_v4().to_string(),
            pending: Vec::new(),
            boundaries: Vec::new(),
        };
        let mut sessions = self.sessions.lock().unwrap();
        if sessions.contains_key(&key) {
            return Err(ApiError::new(
                ErrorCode::Conflict,
                "transaction already started",
            ));
        }
        sessions.insert(key.clone(), Arc::new(Mutex::new(session)));

        Ok(SqlTxStatusResponse {
            active: true,
            conn_id: key.conn_id,
            generation: key.generation,
            owner_id: key.owner_id,
            started_at: Some(started_at),
            statement_count: 0,
            savepoints: Vec::new(),
        })
    }

    fn take_session(
        &self,
        key: &TxSessionKey,
        session: &Arc<Mutex<ActiveTxSession>>,
    ) -> Result<(), ApiError> {
        let mut sessions = self.sessions.lock().unwrap();
        if !sessions
            .get(key)
            .is_some_and(|current| Arc::ptr_eq(current, session))
        {
            return Err(ApiError::new(
                ErrorCode::ConnectionClosed,
                "transaction revoked",
            ));
        }
        sessions.remove(key);
        Ok(())
    }

    pub async fn commit(
        &self,
        registry: &ConnectionRegistry,
        request: SqlTxBaseRequest,
    ) -> Result<SqlTxStatusResponse, ApiError> {
        self.commit_with_limit(registry, request, WriteLimit::default())
            .await
    }

    async fn commit_with_limit(
        &self,
        registry: &ConnectionRegistry,
        request: SqlTxBaseRequest,
        limit: WriteLimit<'_>,
    ) -> Result<SqlTxStatusResponse, ApiError> {
        let lease = ConnectionLease {
            conn_id: request.conn_id.clone(),
            generation: ConnectionGeneration(request.generation),
        };
        let _ = registry.driver_for_lease(&lease)?;

        let key = TxSessionKey {
            conn_id: request.conn_id.clone(),
            generation: request.generation,
            owner_id: request.owner_id.clone(),
        };
        let (sess_arc, _operation) = self.acquire(&key).await?;
        // Savepoint rollback removes the same pending entries used for auditing.
        let rows = sess_arc
            .lock()
            .unwrap()
            .pending
            .iter()
            .fold(0u64, |sum, (_, _, n)| sum.saturating_add(*n));
        limit.confirm(rows, true).await?;
        registry.driver_for_lease(&lease)?;
        // PostgreSQL reports a successful ROLLBACK command tag for COMMIT in an
        // aborted transaction. Probe first, retaining the session for rollback.
        let (probe, audit_ids) = {
            let s = sess_arc.lock().unwrap();
            let probe = match &s.backend {
                TxBackendSession::Postgres(conn) => Some(conn.clone()),
                _ => None,
            };
            (
                probe,
                s.pending
                    .iter()
                    .map(|(_, id, _)| id.clone())
                    .collect::<Vec<_>>(),
            )
        };
        let context = |err| write_outcome::with_audit(err, key.generation, &audit_ids);
        if let Some(pg) = probe {
            let mut conn = pg.lock().await;
            match tokio::time::timeout(write_outcome::PRECHECK, (&mut **conn).execute("SELECT 1"))
                .await
            {
                Ok(Ok(_)) => (),
                Ok(Err(e))
                    if e.as_database_error().and_then(|db| db.code()).as_deref()
                        == Some("25P02") =>
                {
                    return Err(context(ApiError::new(ErrorCode::InvalidSql, "事务已中止，未发送提交，请回滚或回到保存点。")
                        .with_details(serde_json::json!({"phase":"precheck", "outcome":"notSent", "active":true}))));
                }
                _ => {
                    self.take_session(&key, &sess_arc)?;
                    return Err(context(ApiError::new(ErrorCode::ConnectionClosed, "事务预检未完成，未发送提交，连接已关闭。")
                        .with_details(serde_json::json!({"phase":"precheck", "outcome":"notSent", "active":false}))));
                }
            }
        }
        self.take_session(&key, &sess_arc)?;

        let backend_kind = {
            let s = sess_arc.lock().unwrap();
            match &s.backend {
                TxBackendSession::Sqlite(h) => {
                    let (rtx, rrx) = mpsc::channel();
                    h.tx.send(SqliteWorkerCmd::Commit { reply: rtx })
                        .map_err(|_| {
                            ApiError::new(ErrorCode::ConnectionClosed, "SQLite tx worker closed")
                        })?;
                    EitherBackend::Sqlite(rrx)
                }
                TxBackendSession::Postgres(c) => EitherBackend::Postgres(Arc::clone(c)),
                TxBackendSession::Mysql(c) => EitherBackend::Mysql(Arc::clone(c)),
            }
        };

        let res = match backend_kind {
            EitherBackend::Sqlite(rrx) => tokio::task::spawn_blocking(move || {
                rrx.recv().map_err(|_| {
                    ApiError::new(ErrorCode::Internal, "SQLite commit channel closed")
                })?
            })
            .await
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?,
            EitherBackend::Postgres(pg_conn) => {
                let mut conn = pg_conn.lock().await;
                write_outcome::commit((&mut **conn).execute("COMMIT")).await
            }
            EitherBackend::Mysql(my_conn) => {
                let mut conn = my_conn.lock().await;
                write_outcome::commit((&mut **conn).execute("COMMIT")).await
            }
        };
        if let Err(err) = res {
            if err.code == ErrorCode::InvalidSql {
                finish_audit(&sess_arc, 0, AuditStatus::Failed)?;
            }
            return Err(context(err));
        }
        finish_audit(&sess_arc, 0, AuditStatus::Committed).map_err(context)?;
        Ok(SqlTxStatusResponse {
            active: false,
            conn_id: key.conn_id,
            generation: key.generation,
            owner_id: key.owner_id,
            started_at: None,
            statement_count: 0,
            savepoints: Vec::new(),
        })
    }

    pub async fn rollback(
        &self,
        request: SqlTxRollbackRequest,
    ) -> Result<SqlTxStatusResponse, ApiError> {
        let key = TxSessionKey {
            conn_id: request.conn_id.clone(),
            generation: request.generation,
            owner_id: request.owner_id.clone(),
        };

        if let Some(sp_raw) = request
            .savepoint
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            let sp = validate_savepoint_name(sp_raw)?;
            let (sess_arc, _operation) = self.acquire(&key).await?;
            let idx = savepoint_index(&sess_arc, &sp)?;
            exec_tx_control(&sess_arc, &format!("ROLLBACK TO SAVEPOINT {sp}")).await?;
            let boundary = {
                let mut s = sess_arc.lock().unwrap();
                s.savepoints.truncate(idx + 1);
                s.boundaries.truncate(idx + 1);
                s.boundaries[idx]
            };
            finish_audit(&sess_arc, boundary, AuditStatus::Compensated)?;
            let s = sess_arc.lock().unwrap();
            return Ok(SqlTxStatusResponse {
                active: true,
                conn_id: key.conn_id,
                generation: key.generation,
                owner_id: key.owner_id,
                started_at: Some(s.started_at.clone()),
                statement_count: s.statement_count,
                savepoints: s.savepoints.clone(),
            });
        }

        if self.sessions.lock().unwrap().contains_key(&key) {
            let (sess_arc, _operation) = self.acquire(&key).await?;
            self.take_session(&key, &sess_arc)?;
            rollback_session(&sess_arc).await?;
        }

        Ok(SqlTxStatusResponse {
            active: false,
            conn_id: key.conn_id,
            generation: key.generation,
            owner_id: key.owner_id,
            started_at: None,
            statement_count: 0,
            savepoints: Vec::new(),
        })
    }

    pub async fn savepoint(
        &self,
        registry: &ConnectionRegistry,
        request: SqlTxSavepointRequest,
    ) -> Result<SqlTxStatusResponse, ApiError> {
        let lease = ConnectionLease {
            conn_id: request.conn_id.clone(),
            generation: ConnectionGeneration(request.generation),
        };
        let _ = registry.driver_for_lease(&lease)?;

        let sp = validate_savepoint_name(&request.name)?;
        let key = TxSessionKey {
            conn_id: request.conn_id.clone(),
            generation: request.generation,
            owner_id: request.owner_id.clone(),
        };
        let (sess_arc, _operation) = self.acquire(&key).await?;
        let release = match request.action {
            SavepointAction::Create => {
                if savepoint_index(&sess_arc, &sp).is_ok() {
                    return Err(ApiError::new(ErrorCode::Conflict, "duplicate savepoint"));
                }
                exec_tx_control(&sess_arc, &format!("SAVEPOINT {sp}")).await?;
                None
            }
            SavepointAction::Release => {
                let idx = savepoint_index(&sess_arc, &sp)?;
                exec_tx_control(&sess_arc, &format!("RELEASE SAVEPOINT {sp}")).await?;
                Some(idx)
            }
        };
        let mut s = sess_arc.lock().unwrap();
        if let Some(idx) = release {
            if s.engine == EngineKind::Mysql {
                s.savepoints.remove(idx);
                s.boundaries.remove(idx);
            } else {
                s.savepoints.truncate(idx);
                s.boundaries.truncate(idx);
            }
        } else {
            let boundary = s.pending.len();
            s.savepoints.push(sp);
            s.boundaries.push(boundary);
        }
        Ok(SqlTxStatusResponse {
            active: true,
            conn_id: key.conn_id,
            generation: key.generation,
            owner_id: key.owner_id,
            started_at: Some(s.started_at.clone()),
            statement_count: s.statement_count,
            savepoints: s.savepoints.clone(),
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn exec_in_tx(
        &self,
        window_label: &str,
        registry: &ConnectionRegistry,
        capabilities: &dyn CapabilityStore,
        masking: &dyn MaskingPolicy,
        audit_sink: Arc<dyn AuditSink>,
        request: SqlTxExecRequest,
    ) -> Result<SqlTxExecResponse, ApiError> {
        let sql = request.sql.trim();
        if sql.is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidSql,
                "SQL statement must not be empty",
            ));
        }

        let lease = ConnectionLease {
            conn_id: request.conn_id.clone(),
            generation: ConnectionGeneration(request.generation),
        };
        let cfg = registry.get_config(&lease.conn_id)?;
        let _ = registry.driver_for_lease(&lease)?;

        let key = TxSessionKey {
            conn_id: request.conn_id.clone(),
            generation: request.generation,
            owner_id: request.owner_id.clone(),
        };
        let (sess_arc, _operation) = self.acquire(&key).await?;
        let transaction_id = sess_arc.lock().unwrap().transaction_id.clone();
        let dialect = match cfg.engine {
            EngineKind::Sqlite => SqlDialect::Sqlite,
            EngineKind::Mysql => SqlDialect::Mysql,
            EngineKind::Postgres => SqlDialect::Postgres,
        };
        let analysis = DefaultSqlGuard
            .analyze(SqlGuardRequest {
                dialect,
                sql,
                mode: SqlExecutionMode::Ddl,
                allow_multi_statement: false,
            })
            .map_err(ApiError::from)?;
        let stmt = analysis
            .statements
            .first()
            .ok_or_else(|| ApiError::new(ErrorCode::InvalidSql, "no executable SQL statement"))?;

        if cfg.engine == EngineKind::Mysql && (stmt.is_ddl || stmt.kind == StatementKind::Truncate)
        {
            return Err(ApiError::new(
                ErrorCode::SqlWriteBlocked,
                "MySQL 结构变更可能隐式提交，请在手动事务外执行",
            ));
        }
        if stmt.kind == StatementKind::Transaction {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "use transaction controls (Commit / Rollback / Savepoint) instead of raw BEGIN/COMMIT/ROLLBACK SQL",
            ));
        }

        if analysis.requires_confirmation {
            let expected_target = analysis
                .target_objects
                .first()
                .map(|t| t.name.clone())
                .ok_or_else(|| {
                    ApiError::new(
                        ErrorCode::DangerousSqlConfirmationRequired,
                        "dangerous SQL target object could not be resolved; execution blocked fail-closed",
                    )
                })?;
            let confirmed = request
                .confirmed_target_name
                .as_deref()
                .map(str::trim)
                .unwrap_or("");
            if confirmed != expected_target {
                let mut err = ApiError::new(
                    ErrorCode::DangerousSqlConfirmationRequired,
                    format!(
                        "dangerous SQL ({:?}) requires exact target table confirmation '{}'",
                        stmt.kind, expected_target
                    ),
                );
                err.details = Some(serde_json::json!({
                    "targetName": expected_target,
                    "statementKind": stmt.kind,
                    "summary": stmt.summary,
                }));
                return Err(err);
            }
        }

        let is_mutating = stmt.is_write || stmt.is_ddl;
        if is_mutating && cfg.read_only {
            let token = request.write_capability.as_deref().ok_or_else(|| {
                ApiError::new(
                    ErrorCode::Forbidden,
                    "write/DDL SQL on read-only/PROD connection requires an active WriteCapability",
                )
            })?;
            capabilities
                .verify_token(
                    token,
                    &lease,
                    &request.owner_id,
                    window_label,
                    CapabilityScope {
                        sql_write: stmt.is_write,
                        ddl: stmt.is_ddl,
                        ..Default::default()
                    },
                )
                .map_err(ApiError::from)?;
        }

        let started = Instant::now();
        if !is_mutating {
            let row_limit = request
                .row_limit
                .unwrap_or(500)
                .clamp(1, TX_SELECT_ROW_LIMIT);
            let (col_metas, raw_rows, truncated) = exec_tx_read(&sess_arc, sql, row_limit).await?;
            let mask_ctx = MaskingContext {
                conn_id: lease.conn_id.clone(),
                table_name: None,
                row_key: None,
                owner_id: request.owner_id.clone(),
                action: MaskAction::SqlResult,
                reveal_token: None,
                export_unmasked_authorized: false,
            };
            let mut masked_rows = Vec::with_capacity(raw_rows.len());
            for cells in raw_rows {
                let masked = masking
                    .apply(
                        &mask_ctx,
                        OwnedRow {
                            columns: col_metas.clone(),
                            cells,
                        },
                    )
                    .map_err(ApiError::from)?;
                masked_rows.push(masked.cells);
            }
            let col_names: Vec<String> = col_metas.into_iter().map(|c| c.name).collect();

            let tx_status = {
                let mut s = sess_arc.lock().unwrap();
                s.statement_count += 1;
                SqlTxStatusResponse {
                    active: true,
                    conn_id: key.conn_id,
                    generation: key.generation,
                    owner_id: key.owner_id,
                    started_at: Some(s.started_at.clone()),
                    statement_count: s.statement_count,
                    savepoints: s.savepoints.clone(),
                }
            };
            let elapsed_ms = started.elapsed().as_millis() as u64;
            let row_count = masked_rows.len();
            return Ok(SqlTxExecResponse {
                statement_kind: stmt.kind,
                is_write: false,
                is_ddl: false,
                elapsed_ms,
                rows_affected: 0,
                columns: col_names,
                rows: masked_rows,
                truncated,
                audit_id: None,
                message: format!("事务内查询返回 {row_count} 行 ({elapsed_ms} ms)"),
                tx_status,
            });
        }

        // Write / DDL inside open transaction -> AEAD audit lifecycle
        let audit_id = Uuid::new_v4().to_string();
        let payload_bytes = serde_json::to_vec(&serde_json::json!({
            "sql": sql,
            "statementKind": stmt.kind,
            "isDdl": stmt.is_ddl,
            "inTransaction": true,
        }))
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
        let sealed_before = audit_sink
            .seal_payload(&payload_bytes)
            .map_err(ApiError::from)?;
        audit_sink
            .append(AuditRecordInput {
                audit_id: audit_id.clone(),
                conn_id: lease.conn_id.clone(),
                generation: lease.generation.0,
                owner_id_hash: hash_audit_field(&request.owner_id),
                action: if stmt.is_ddl {
                    AuditAction::Ddl
                } else {
                    AuditAction::Query
                },
                request_hash: analysis.normalized_sql_hash.clone(),
                target: analysis.target_objects.first().cloned(),
                before: Some(sealed_before),
                after: None,
                metadata: serde_json::json!({
                    "kind": if stmt.is_ddl { "sql_tx_ddl" } else { "sql_tx_write" },
                    "statementKind": format!("{:?}", stmt.kind),
                    "engine": format!("{:?}", cfg.engine),
                    "inTransaction": true,
                    "transactionId": transaction_id,
                }),
                status: AuditStatus::Pending,
            })
            .map_err(ApiError::from)?;
        audit_sink.flush().map_err(ApiError::from)?;

        let exec_res = exec_tx_write(&sess_arc, sql, stmt).await;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let rows_affected = match exec_res {
            Ok(n) => n,
            Err(err) => {
                let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, None);
                let _ = audit_sink.flush();
                return Err(err);
            }
        };

        sess_arc.lock().unwrap().pending.push((
            audit_sink.clone(),
            audit_id.clone(),
            rows_affected,
        ));
        let after_bytes = serde_json::to_vec(&serde_json::json!({
            "rowsAffected": rows_affected,
            "elapsedMs": elapsed_ms,
            "statementKind": stmt.kind,
            "inTransaction": true,
        }))
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
        let sealed_after = audit_sink
            .seal_payload(&after_bytes)
            .map_err(ApiError::from)?;
        audit_sink
            .update_status(&audit_id, AuditStatus::Pending, Some(sealed_after))
            .map_err(ApiError::from)?;
        audit_sink.flush().map_err(ApiError::from)?;

        let tx_status = {
            let mut s = sess_arc.lock().unwrap();
            s.statement_count += 1;
            SqlTxStatusResponse {
                active: true,
                conn_id: key.conn_id,
                generation: key.generation,
                owner_id: key.owner_id,
                started_at: Some(s.started_at.clone()),
                statement_count: s.statement_count,
                savepoints: s.savepoints.clone(),
            }
        };

        Ok(SqlTxExecResponse {
            statement_kind: stmt.kind,
            is_write: stmt.is_write,
            is_ddl: stmt.is_ddl,
            elapsed_ms,
            rows_affected,
            columns: Vec::new(),
            rows: Vec::new(),
            truncated: false,
            audit_id: Some(audit_id),
            message: format!(
                "事务内 {:?} 执行成功，影响 {rows_affected} 行（未提交，{elapsed_ms} ms）",
                stmt.kind
            ),
            tx_status,
        })
    }
}

enum EitherBackend {
    Sqlite(mpsc::Receiver<Result<(), ApiError>>),
    Postgres(Arc<tokio::sync::Mutex<sqlx::pool::PoolConnection<sqlx::Postgres>>>),
    Mysql(Arc<tokio::sync::Mutex<sqlx::pool::PoolConnection<sqlx::MySql>>>),
}

fn savepoint_index(session: &Mutex<ActiveTxSession>, name: &str) -> Result<usize, ApiError> {
    session
        .lock()
        .unwrap()
        .savepoints
        .iter()
        .position(|sp| sp.eq_ignore_ascii_case(name))
        .ok_or_else(|| ApiError::new(ErrorCode::InvalidRequest, "unknown savepoint"))
}

fn finish_audit(
    session: &Mutex<ActiveTxSession>,
    boundary: usize,
    status: AuditStatus,
) -> Result<(), ApiError> {
    let records = session.lock().unwrap().pending.split_off(boundary);
    let mut failed = false;
    for (sink, id, _) in records {
        if sink.update_status(&id, status, None).is_err() || sink.flush().is_err() {
            failed = true;
        }
    }
    if failed {
        return Err(match status {
            AuditStatus::Committed => write_outcome::audit_failure(),
            AuditStatus::Failed => ApiError::new(
                ErrorCode::AuditWriteFailed,
                "数据库拒绝提交，审计状态更新失败。",
            ),
            _ => ApiError::new(
                ErrorCode::AuditWriteFailed,
                "数据库已回滚，审计状态未能全部更新，请核对。",
            ),
        });
    }
    Ok(())
}

async fn rollback_session(session: &Arc<Mutex<ActiveTxSession>>) -> Result<(), ApiError> {
    let backend = {
        let s = session.lock().unwrap();
        match &s.backend {
            TxBackendSession::Sqlite(h) => {
                h.interrupt.interrupt();
                let (tx, rx) = mpsc::channel();
                h.tx.send(SqliteWorkerCmd::Rollback { reply: tx })
                    .map_err(|_| {
                        ApiError::new(
                            ErrorCode::ConnectionClosed,
                            "SQLite worker closed before rollback",
                        )
                    })?;
                EitherBackend::Sqlite(rx)
            }
            TxBackendSession::Postgres(c) => EitherBackend::Postgres(c.clone()),
            TxBackendSession::Mysql(c) => EitherBackend::Mysql(c.clone()),
        }
    };
    let unknown = || ApiError::new(ErrorCode::Internal, "未能确认回滚结果，请核对数据库");
    match backend {
        EitherBackend::Sqlite(rx) => tokio::task::spawn_blocking(move || rx.recv())
            .await
            .map_err(|_| unknown())?
            .map_err(|_| unknown())??,
        EitherBackend::Postgres(c) => {
            (&mut **c.lock().await)
                .execute("ROLLBACK")
                .await
                .map_err(|_| unknown())?;
        }
        EitherBackend::Mysql(c) => {
            (&mut **c.lock().await)
                .execute("ROLLBACK")
                .await
                .map_err(|_| unknown())?;
        }
    }
    finish_audit(session, 0, AuditStatus::Compensated)
}

fn cleanup_session_rollback(session: Arc<Mutex<ActiveTxSession>>) {
    let op = session.lock().unwrap().operation.clone();
    // Revoke idle SQLite sessions synchronously, including during application shutdown.
    if let Ok(_guard) = op.try_lock() {
        let confirmed = match &session.lock().unwrap().backend {
            TxBackendSession::Sqlite(h) => Some(h.rollback_confirmed()),
            _ => None,
        };
        if let Some(done) = confirmed {
            if done {
                let _ = finish_audit(&session, 0, AuditStatus::Compensated);
            }
            return;
        }
    }
    tauri::async_runtime::spawn(async move {
        let _guard = op.lock().await;
        let _ = rollback_session(&session).await;
    });
}

async fn exec_tx_control(
    sess_arc: &Arc<Mutex<ActiveTxSession>>,
    sql: &str,
) -> Result<(), ApiError> {
    let sql_owned = sql.to_string();
    let backend = {
        let s = sess_arc.lock().unwrap();
        match &s.backend {
            TxBackendSession::Sqlite(h) => {
                let (rtx, rrx) = mpsc::channel();
                h.tx.send(SqliteWorkerCmd::ExecBatch {
                    sql: sql_owned.clone(),
                    reply: rtx,
                })
                .map_err(|_| {
                    ApiError::new(ErrorCode::ConnectionClosed, "SQLite tx worker closed")
                })?;
                EitherBackend::Sqlite(rrx)
            }
            TxBackendSession::Postgres(c) => EitherBackend::Postgres(Arc::clone(c)),
            TxBackendSession::Mysql(c) => EitherBackend::Mysql(Arc::clone(c)),
        }
    };
    match backend {
        EitherBackend::Sqlite(rrx) => tokio::task::spawn_blocking(move || {
            rrx.recv().map_err(|_| {
                ApiError::new(ErrorCode::Internal, "SQLite tx worker channel closed")
            })?
        })
        .await
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?,
        EitherBackend::Postgres(c) => {
            let mut conn = c.lock().await;
            (&mut **conn)
                .execute(sql_owned.as_str())
                .await
                .map(|_| ())
                .map_err(|e| {
                    ApiError::new(
                        ErrorCode::InvalidSql,
                        format!("PostgreSQL tx control failed: {e}"),
                    )
                })
        }
        EitherBackend::Mysql(c) => {
            let mut conn = c.lock().await;
            (&mut **conn)
                .execute(sql_owned.as_str())
                .await
                .map(|_| ())
                .map_err(|e| {
                    ApiError::new(
                        ErrorCode::InvalidSql,
                        format!("MySQL tx control failed: {e}"),
                    )
                })
        }
    }
}

async fn exec_tx_write(
    sess_arc: &Arc<Mutex<ActiveTxSession>>,
    sql: &str,
    stmt: &crate::security::sql_guard::StatementAnalysis,
) -> Result<u64, ApiError> {
    let sql_owned = sql.to_string();
    enum WriteTarget {
        Sqlite(mpsc::Receiver<Result<u64, ApiError>>),
        Postgres(Arc<tokio::sync::Mutex<sqlx::pool::PoolConnection<sqlx::Postgres>>>),
        Mysql(Arc<tokio::sync::Mutex<sqlx::pool::PoolConnection<sqlx::MySql>>>),
    }
    let target = {
        let s = sess_arc.lock().unwrap();
        match &s.backend {
            TxBackendSession::Sqlite(h) => {
                let (rtx, rrx) = mpsc::channel();
                h.tx.send(SqliteWorkerCmd::ExecWrite {
                    sql: sql_owned.clone(),
                    reply: rtx,
                })
                .map_err(|_| {
                    ApiError::new(ErrorCode::ConnectionClosed, "SQLite tx worker closed")
                })?;
                WriteTarget::Sqlite(rrx)
            }
            TxBackendSession::Postgres(c) => WriteTarget::Postgres(Arc::clone(c)),
            TxBackendSession::Mysql(c) => WriteTarget::Mysql(Arc::clone(c)),
        }
    };
    match target {
        WriteTarget::Sqlite(rrx) => tokio::task::spawn_blocking(move || {
            rrx.recv().map_err(|_| {
                ApiError::new(ErrorCode::Internal, "SQLite tx worker channel closed")
            })?
        })
        .await
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?,
        WriteTarget::Postgres(c) => {
            let mut conn = c.lock().await;
            (&mut **conn)
                .execute(sql_owned.as_str())
                .await
                .map(|done| done.rows_affected())
                .map_err(|e| {
                    let s = super::query::StructuredDbError::from_postgres_sqlx(e);
                    ApiError::new(
                        ErrorCode::InvalidSql,
                        format!("PostgreSQL statement failed: {}", s.legacy_message),
                    )
                    .with_details(s.to_api_error_details(false))
                })
        }
        WriteTarget::Mysql(c) => {
            let mut conn = c.lock().await;
            super::write_limit::check_mysql_table(
                &mut conn,
                stmt.kind,
                stmt.target_objects.first(),
            )
            .await?;
            (&mut **conn)
                .execute(sql_owned.as_str())
                .await
                .map(|done| done.rows_affected())
                .map_err(|e| {
                    let s = super::query::StructuredDbError::from_mysql_sqlx(e);
                    ApiError::new(ErrorCode::InvalidSql, s.legacy_message.clone())
                        .with_details(s.to_api_error_details(false))
                })
        }
    }
}

async fn exec_tx_read(
    sess_arc: &Arc<Mutex<ActiveTxSession>>,
    sql: &str,
    row_limit: usize,
) -> TxReadResult {
    let sql_owned = sql.to_string();
    enum ReadTarget {
        Sqlite(mpsc::Receiver<TxReadResult>),
        Postgres(Arc<tokio::sync::Mutex<sqlx::pool::PoolConnection<sqlx::Postgres>>>),
        Mysql(Arc<tokio::sync::Mutex<sqlx::pool::PoolConnection<sqlx::MySql>>>),
    }
    let target = {
        let s = sess_arc.lock().unwrap();
        let _ = s.engine;
        match &s.backend {
            TxBackendSession::Sqlite(h) => {
                let (rtx, rrx) = mpsc::channel();
                h.tx.send(SqliteWorkerCmd::ExecRead {
                    sql: sql_owned.clone(),
                    row_limit,
                    reply: rtx,
                })
                .map_err(|_| {
                    ApiError::new(ErrorCode::ConnectionClosed, "SQLite tx worker closed")
                })?;
                ReadTarget::Sqlite(rrx)
            }
            TxBackendSession::Postgres(c) => ReadTarget::Postgres(Arc::clone(c)),
            TxBackendSession::Mysql(c) => ReadTarget::Mysql(Arc::clone(c)),
        }
    };

    match target {
        ReadTarget::Sqlite(rrx) => tokio::task::spawn_blocking(move || {
            rrx.recv().map_err(|_| {
                ApiError::new(ErrorCode::Internal, "SQLite tx worker channel closed")
            })?
        })
        .await
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?,
        ReadTarget::Postgres(c) => {
            let mut conn = c.lock().await;
            let rows = sqlx::query(sql_owned.as_str())
                .fetch(&mut **conn)
                .take(row_limit + 1)
                .try_collect::<Vec<_>>()
                .await
                .map_err(|e| {
                    let s = super::query::StructuredDbError::from_postgres_sqlx(e);
                    ApiError::new(
                        ErrorCode::InvalidSql,
                        format!("PostgreSQL query failed: {}", s.legacy_message),
                    )
                    .with_details(s.to_api_error_details(false))
                })?;
            let truncated = rows.len() > row_limit;
            let slice = if truncated {
                &rows[..row_limit]
            } else {
                &rows[..]
            };
            let columns: Vec<ColumnMeta> = slice
                .first()
                .map(|r| {
                    r.columns()
                        .iter()
                        .map(|c| ColumnMeta {
                            name: c.name().to_string(),
                            data_type: c.type_info().name().to_string(),
                            nullable: true,
                            is_primary_key: false,
                        })
                        .collect()
                })
                .unwrap_or_default();
            let mut out_rows = Vec::with_capacity(slice.len());
            for row in slice {
                let mut cells = Vec::with_capacity(row.columns().len());
                for idx in 0..row.columns().len() {
                    cells.push(pg_row_value_to_envelope_v2(row, idx).map_err(ApiError::from)?);
                }
                out_rows.push(cells);
            }
            Ok((columns, out_rows, truncated))
        }
        ReadTarget::Mysql(c) => {
            let mut conn = c.lock().await;
            let rows = sqlx::query(sql_owned.as_str())
                .fetch(&mut **conn)
                .take(row_limit + 1)
                .try_collect::<Vec<_>>()
                .await
                .map_err(|e| {
                    let s = super::query::StructuredDbError::from_mysql_sqlx(e);
                    ApiError::new(
                        ErrorCode::InvalidSql,
                        format!("MySQL query failed: {}", s.legacy_message),
                    )
                    .with_details(s.to_api_error_details(false))
                })?;
            let truncated = rows.len() > row_limit;
            let slice = if truncated {
                &rows[..row_limit]
            } else {
                &rows[..]
            };
            let columns: Vec<ColumnMeta> = slice
                .first()
                .map(|r| {
                    r.columns()
                        .iter()
                        .map(|c| ColumnMeta {
                            name: c.name().to_string(),
                            data_type: c.type_info().name().to_string(),
                            nullable: true,
                            is_primary_key: false,
                        })
                        .collect()
                })
                .unwrap_or_default();
            let mut out_rows = Vec::with_capacity(slice.len());
            for row in slice {
                let mut cells = Vec::with_capacity(row.columns().len());
                for idx in 0..row.columns().len() {
                    cells.push(mysql_row_value_to_envelope_v2(row, idx).map_err(ApiError::from)?);
                }
                out_rows.push(cells);
            }
            Ok((columns, out_rows, truncated))
        }
    }
}

#[tauri::command]
pub fn sql_tx_status(
    tx_mgr: State<'_, Arc<SqlTransactionManager>>,
    conn_id: String,
    generation: u64,
    owner_id: String,
) -> Result<SqlTxStatusResponse, ApiError> {
    Ok(tx_mgr.status(&conn_id, generation, &owner_id))
}

#[tauri::command]
pub async fn sql_tx_begin(
    window: WebviewWindow,
    registry: State<'_, Arc<ConnectionRegistry>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    tx_mgr: State<'_, Arc<SqlTransactionManager>>,
    request: SqlTxBaseRequest,
) -> Result<SqlTxStatusResponse, ApiError> {
    tx_mgr
        .begin(
            window.label(),
            registry.as_ref(),
            capabilities.as_ref(),
            request,
        )
        .await
}

#[tauri::command]
pub async fn sql_tx_commit(
    window: WebviewWindow,
    on_confirm: tauri::ipc::Channel<WritePrompt>,
    registry: State<'_, Arc<ConnectionRegistry>>,
    tx_mgr: State<'_, Arc<SqlTransactionManager>>,
    request: SqlTxBaseRequest,
) -> Result<SqlTxStatusResponse, ApiError> {
    tx_mgr
        .commit_with_limit(
            registry.as_ref(),
            request,
            WriteLimit::desktop(&window, on_confirm),
        )
        .await
}

#[tauri::command]
pub async fn sql_tx_rollback(
    tx_mgr: State<'_, Arc<SqlTransactionManager>>,
    request: SqlTxRollbackRequest,
) -> Result<SqlTxStatusResponse, ApiError> {
    tx_mgr.rollback(request).await
}

#[tauri::command]
pub async fn sql_tx_savepoint(
    registry: State<'_, Arc<ConnectionRegistry>>,
    tx_mgr: State<'_, Arc<SqlTransactionManager>>,
    request: SqlTxSavepointRequest,
) -> Result<SqlTxStatusResponse, ApiError> {
    tx_mgr.savepoint(registry.as_ref(), request).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn sql_tx_exec(
    window: WebviewWindow,
    registry: State<'_, Arc<ConnectionRegistry>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    masking: State<'_, Arc<DefaultMaskingPolicy>>,
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    tx_mgr: State<'_, Arc<SqlTransactionManager>>,
    request: SqlTxExecRequest,
) -> Result<SqlTxExecResponse, ApiError> {
    tx_mgr
        .exec_in_tx(
            window.label(),
            registry.as_ref(),
            capabilities.as_ref(),
            masking.as_ref(),
            audit_store.inner().clone(),
            request,
        )
        .await
}
