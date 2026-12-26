use crate::api::protocol_v1::{
    ApiError, ErrorCode, QueryRequest, QueryStreamEventV1, QueryV1AckRequest, QueryV1AckResponse,
    QueryV1CancelAck, QueryV1CancelRequest, QueryV1Sink, QueryV1StartResponse,
};
use crate::drivers::lease::ConnectionRegistry;
use crate::drivers::{ConnectionGeneration, ConnectionLease, EngineDriver, EngineKind};
use crate::protocol::CallerContext;
use crate::security::audit::{
    hash_audit_field, AuditAction, AuditRecordInput, AuditSink, AuditStatus,
};
use crate::security::capability::{CapabilityScope, CapabilityStore};
use crate::security::masking::{DefaultMaskingPolicy, MaskingPolicy};
use crate::security::sql_guard::{
    analyze_sql_for_console, DefaultSqlGuard, SqlAnalyzeResponse, SqlDialect, SqlExecutionMode,
    SqlGuard, SqlGuardRequest, StatementKind,
};
use crate::storage::audit_store::SqliteAuditStore;
use crate::tasks::TaskManager;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tauri::{State, WebviewWindow};
use uuid::Uuid;

struct TauriQueryV1ChannelSink {
    channel: Channel<QueryStreamEventV1>,
}

impl QueryV1Sink for TauriQueryV1ChannelSink {
    fn send(&self, event: QueryStreamEventV1) -> Result<(), String> {
        self.channel.send(event).map_err(|e| e.to_string())
    }
}

fn caller_from_window_v1(
    window: &WebviewWindow,
    owner_id: String,
    conn_generation: u64,
) -> Result<CallerContext, ApiError> {
    let url = window.url().map_err(|e| {
        ApiError::new(
            ErrorCode::Forbidden,
            format!("unable to inspect webview url: {e}"),
        )
    })?;
    Ok(CallerContext {
        window_label: window.label().to_string(),
        webview_label: window.label().to_string(),
        origin: url.as_str().to_string(),
        conn_generation,
        owner_id,
    })
}

/// Strictly routes `query_v1_start` through registered `ConnectionRegistry` leases and
/// `DefaultMaskingPolicy` across SQLite / PostgreSQL / MySQL. Never silently falls back
/// to a local SQLite dataset for unregistered connection IDs.
#[tauri::command]
pub fn query_v1_start(
    window: WebviewWindow,
    manager: State<'_, Arc<TaskManager>>,
    registry: State<'_, Arc<ConnectionRegistry>>,
    masking: State<'_, Arc<DefaultMaskingPolicy>>,
    request: QueryRequest,
    on_event: Channel<QueryStreamEventV1>,
) -> Result<QueryV1StartResponse, ApiError> {
    let caller = caller_from_window_v1(&window, request.owner_id.clone(), request.generation)?;
    let sink: Arc<dyn QueryV1Sink> = Arc::new(TauriQueryV1ChannelSink { channel: on_event });
    let policy: Arc<dyn MaskingPolicy> = masking.inner().clone();
    manager.start_query_v1_with_registry_and_masking(&registry, policy, caller, request, sink)
}

#[tauri::command]
pub fn query_v1_ack(
    window: WebviewWindow,
    manager: State<'_, Arc<TaskManager>>,
    request: QueryV1AckRequest,
) -> Result<QueryV1AckResponse, ApiError> {
    let caller = caller_from_window_v1(&window, request.owner_id.clone(), request.generation)?;
    manager.ack_query_v1(caller, request)
}

#[tauri::command]
pub fn query_v1_cancel(
    window: WebviewWindow,
    manager: State<'_, Arc<TaskManager>>,
    request: QueryV1CancelRequest,
) -> Result<QueryV1CancelAck, ApiError> {
    let caller = caller_from_window_v1(&window, request.owner_id.clone(), request.generation)?;
    manager.cancel_query_v1(caller, request)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlExecuteWriteRequest {
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub sql: String,
    #[serde(default)]
    pub write_capability: Option<String>,
    #[serde(default)]
    pub confirmed_target_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlExecuteWriteResponse {
    pub audit_id: String,
    pub rows_affected: u64,
    pub elapsed_ms: u64,
    pub statement_kind: StatementKind,
    pub is_ddl: bool,
    pub message: String,
}

/// Executes a single guarded write or DDL statement across SQLite / PostgreSQL / MySQL:
/// - Rejects multi-statement scripts (`allow_multi_statement = false`) and pure read-only queries.
/// - Enforces fail-closed `DefaultSqlGuard` analysis & exact target table-name confirmation for
///   dangerous statements (`DROP`, `TRUNCATE`, `UPDATE`/`DELETE` without `WHERE`).
/// - Enforces backend `WriteCapability` (`sql_write` and/or `ddl`) whenever `cfg.read_only == true`
///   (including ALL `PROD` connections).
/// - Persists ChaCha20-Poly1305 AEAD audit records (`pending -> committed | failed`).
pub async fn execute_sql_write_with_stores(
    window_label: &str,
    registry: &ConnectionRegistry,
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    request: SqlExecuteWriteRequest,
) -> Result<SqlExecuteWriteResponse, ApiError> {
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
    let driver = registry.driver_for_lease(&lease)?;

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
        .ok_or_else(|| ApiError::new(ErrorCode::InvalidSql, "no executable SQL statement found"))?;

    if !stmt.is_write && !stmt.is_ddl {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "read-only SQL must execute through streaming query_v1_start",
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

    if cfg.read_only {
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

    let audit_id = Uuid::new_v4().to_string();
    let payload_bytes = serde_json::to_vec(&serde_json::json!({
        "sql": sql,
        "statementKind": stmt.kind,
        "isDdl": stmt.is_ddl,
    }))
    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let sealed_before = audit_sink
        .seal_payload(&payload_bytes)
        .map_err(ApiError::from)?;

    let action = if stmt.is_ddl {
        AuditAction::Ddl
    } else {
        AuditAction::Query
    };

    audit_sink
        .append(AuditRecordInput {
            audit_id: audit_id.clone(),
            conn_id: lease.conn_id.clone(),
            generation: lease.generation.0,
            owner_id_hash: hash_audit_field(&request.owner_id),
            action,
            request_hash: analysis.normalized_sql_hash.clone(),
            target: analysis.target_objects.first().cloned(),
            before: Some(sealed_before),
            after: None,
            metadata: serde_json::json!({
                "kind": if stmt.is_ddl { "sql_ddl" } else { "sql_write" },
                "statementKind": format!("{:?}", stmt.kind),
                "engine": format!("{:?}", cfg.engine),
            }),
            status: AuditStatus::Pending,
        })
        .map_err(ApiError::from)?;
    audit_sink.flush().map_err(ApiError::from)?;

    let started = Instant::now();
    let exec_result: Result<u64, ApiError> = match driver.as_ref() {
        EngineDriver::Sqlite(_) => {
            let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
            let conn = Connection::open(&db_path).map_err(|e| {
                ApiError::new(
                    ErrorCode::ConnectionFailed,
                    format!("failed to open SQLite DB for SQL execution: {e}"),
                )
            })?;
            conn.busy_timeout(Duration::from_secs(5))
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            conn.execute_batch("BEGIN IMMEDIATE")
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            match conn.execute(sql, []) {
                Ok(n) => {
                    if let Err(e) = conn.execute_batch("COMMIT") {
                        let _ = conn.execute_batch("ROLLBACK");
                        Err(ApiError::new(ErrorCode::Internal, e.to_string()))
                    } else {
                        Ok(n as u64)
                    }
                }
                Err(e) => {
                    let _ = conn.execute_batch("ROLLBACK");
                    Err(ApiError::new(
                        ErrorCode::InvalidSql,
                        format!("SQLite statement failed and rolled back: {e}"),
                    ))
                }
            }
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
            sqlx::Executor::execute(&mut *conn, "BEGIN")
                .await
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            match sqlx::Executor::execute(&mut *conn, sql).await {
                Ok(done) => {
                    if let Err(e) = sqlx::Executor::execute(&mut *conn, "COMMIT").await {
                        let _ = sqlx::Executor::execute(&mut *conn, "ROLLBACK").await;
                        Err(ApiError::new(ErrorCode::Internal, e.to_string()))
                    } else {
                        Ok(done.rows_affected())
                    }
                }
                Err(e) => {
                    let _ = sqlx::Executor::execute(&mut *conn, "ROLLBACK").await;
                    Err(ApiError::new(
                        ErrorCode::InvalidSql,
                        format!("PostgreSQL statement failed and rolled back: {e}"),
                    ))
                }
            }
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
            if stmt.is_ddl {
                sqlx::Executor::execute(&mut *conn, sql)
                    .await
                    .map(|done| done.rows_affected())
                    .map_err(|e| {
                        ApiError::new(ErrorCode::InvalidSql, format!("MySQL DDL failed: {e}"))
                    })
            } else {
                sqlx::Executor::execute(&mut *conn, "START TRANSACTION")
                    .await
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
                match sqlx::Executor::execute(&mut *conn, sql).await {
                    Ok(done) => {
                        if let Err(e) = sqlx::Executor::execute(&mut *conn, "COMMIT").await {
                            let _ = sqlx::Executor::execute(&mut *conn, "ROLLBACK").await;
                            Err(ApiError::new(ErrorCode::Internal, e.to_string()))
                        } else {
                            Ok(done.rows_affected())
                        }
                    }
                    Err(e) => {
                        let _ = sqlx::Executor::execute(&mut *conn, "ROLLBACK").await;
                        Err(ApiError::new(
                            ErrorCode::InvalidSql,
                            format!("MySQL statement failed and rolled back: {e}"),
                        ))
                    }
                }
            }
        }
    };

    let elapsed_ms = started.elapsed().as_millis() as u64;
    let rows_affected = match exec_result {
        Ok(n) => n,
        Err(err) => {
            let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, None);
            let _ = audit_sink.flush();
            return Err(err);
        }
    };

    let after_bytes = serde_json::to_vec(&serde_json::json!({
        "rowsAffected": rows_affected,
        "elapsedMs": elapsed_ms,
        "statementKind": stmt.kind,
    }))
    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let sealed_after = audit_sink
        .seal_payload(&after_bytes)
        .map_err(ApiError::from)?;
    audit_sink
        .update_status(&audit_id, AuditStatus::Committed, Some(sealed_after))
        .map_err(ApiError::from)?;
    audit_sink.flush().map_err(ApiError::from)?;

    let message = if stmt.is_ddl {
        format!("{:?} 执行成功 ({elapsed_ms} ms)", stmt.kind)
    } else {
        format!(
            "{:?} 执行成功，影响 {rows_affected} 行 ({elapsed_ms} ms)",
            stmt.kind
        )
    };

    Ok(SqlExecuteWriteResponse {
        audit_id,
        rows_affected,
        elapsed_ms,
        statement_kind: stmt.kind,
        is_ddl: stmt.is_ddl,
        message,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlAnalyzeRequest {
    pub conn_id: String,
    pub generation: u64,
    pub sql: String,
}

/// Authoritative Rust SQL console analyzer: validates lease/config, splits statements with exact
/// UTF-16 & line/col spans, and returns per-statement guard verdicts + diagnostics for CodeMirror.
pub fn analyze_sql_with_registry(
    registry: &ConnectionRegistry,
    request: &SqlAnalyzeRequest,
) -> Result<SqlAnalyzeResponse, ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let cfg = registry.get_config(&lease.conn_id)?;
    let _ = registry.driver_for_lease(&lease)?;
    let dialect = match cfg.engine {
        EngineKind::Sqlite => SqlDialect::Sqlite,
        EngineKind::Mysql => SqlDialect::Mysql,
        EngineKind::Postgres => SqlDialect::Postgres,
    };
    Ok(analyze_sql_for_console(dialect, &request.sql, cfg.read_only))
}

#[tauri::command]
pub fn sql_analyze(
    registry: State<'_, Arc<ConnectionRegistry>>,
    request: SqlAnalyzeRequest,
) -> Result<SqlAnalyzeResponse, ApiError> {
    analyze_sql_with_registry(registry.as_ref(), &request)
}

#[tauri::command]
pub async fn sql_execute_write(
    window: WebviewWindow,
    registry: State<'_, Arc<ConnectionRegistry>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    request: SqlExecuteWriteRequest,
) -> Result<SqlExecuteWriteResponse, ApiError> {
    execute_sql_write_with_stores(
        window.label(),
        registry.as_ref(),
        capabilities.as_ref(),
        audit_store.as_ref(),
        request,
    )
    .await
}
