use super::write_limit::{WriteLimit, WritePrompt};
use super::write_outcome::{self, RemoteTx};
use crate::api::protocol_v1::{
    ApiError, ErrorCode, QueryRequest, QueryStreamEventV1, QueryV1AckRequest, QueryV1AckResponse,
    QueryV1CancelAck, QueryV1CancelRequest, QueryV1Sink, QueryV1StartResponse,
};
use crate::commands::transaction::SqlTransactionManager;
use crate::drivers::lease::ConnectionRegistry;
use crate::drivers::{ConnectionGeneration, ConnectionLease, EngineDriver, EngineKind};
use crate::protocol::CallerContext;
use crate::security::audit::{
    hash_audit_field, AuditAction, AuditRecordInput, AuditSink, AuditStatus,
};
use crate::security::capability::{CapabilityScope, CapabilityStore};
use crate::security::masking::{DefaultMaskingPolicy, MaskingPolicy};
use crate::security::sql_guard::{
    analyze_sql_for_console, DefaultSqlGuard, QualifiedName, SqlAnalyzeResponse,
    SqlConsoleStatement, SqlDiagnosticSeverity, SqlDialect, SqlExecutionMode, SqlGuard,
    SqlGuardRequest, StatementKind,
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
pub struct SqlStatementExecutionDto {
    pub index: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_line: Option<usize>,
    pub sql: String,
    pub status: String,
    pub rows_affected: u64,
    pub query_time_ms: u64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub db_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sql_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_error: Option<String>,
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub statements: Vec<SqlStatementExecutionDto>,
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SqlWriteMode {
    #[default]
    Single,
    Script,
}

struct WritePlan {
    kind: StatementKind,
    is_write: bool,
    is_ddl: bool,
    hash: String,
    target: Option<QualifiedName>,
    script: Vec<SqlConsoleStatement>,
}

fn prepare_write(
    dialect: SqlDialect,
    sql: &str,
    mode: SqlWriteMode,
    confirmed_target_name: Option<&str>,
) -> Result<WritePlan, ApiError> {
    if mode == SqlWriteMode::Script {
        // Rebuild the plan from the original text. Never trust client-provided
        // fragments or send the entire script to a driver as a single query.
        let plan = analyze_sql_for_console(dialect, sql, false);
        if !plan.can_execute_multi_write {
            let error = plan
                .diagnostics
                .iter()
                .find(|d| d.severity == SqlDiagnosticSeverity::Error);
            return Err(ApiError::new(
                ErrorCode::MultiStatementBlocked,
                error.map_or_else(
                    || "脚本模式仅允许多条普通写入语句".to_string(),
                    |d| format!("第 {} 行：{}", d.line, d.message),
                ),
            ));
        }
        return Ok(WritePlan {
            kind: StatementKind::Script,
            is_write: true,
            is_ddl: false,
            hash: plan.normalized_sql_hash,
            target: None,
            script: plan.statements,
        });
    }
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
        let confirmed = confirmed_target_name.map(str::trim).unwrap_or("");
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

    Ok(WritePlan {
        kind: stmt.kind,
        is_write: stmt.is_write,
        is_ddl: stmt.is_ddl,
        hash: analysis.normalized_sql_hash,
        target: analysis.target_objects.into_iter().next(),
        script: Vec::new(),
    })
}

/// Non-console callers keep the strict single-statement contract.
pub async fn execute_sql_write_with_stores(
    window_label: &str,
    registry: &ConnectionRegistry,
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    request: SqlExecuteWriteRequest,
) -> Result<SqlExecuteWriteResponse, ApiError> {
    execute_sql_write_with_mode(
        window_label,
        registry,
        capabilities,
        audit_sink,
        request,
        SqlWriteMode::Single,
    )
    .await
}

pub async fn execute_sql_write_with_mode(
    window_label: &str,
    registry: &ConnectionRegistry,
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    request: SqlExecuteWriteRequest,
    mode: SqlWriteMode,
) -> Result<SqlExecuteWriteResponse, ApiError> {
    execute_with_limit(
        window_label,
        registry,
        capabilities,
        audit_sink,
        request,
        mode,
        WriteLimit::default(),
    )
    .await
}

pub(super) async fn execute_with_limit(
    window_label: &str,
    registry: &ConnectionRegistry,
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    request: SqlExecuteWriteRequest,
    mode: SqlWriteMode,
    limit: WriteLimit<'_>,
) -> Result<SqlExecuteWriteResponse, ApiError> {
    let sql = request.sql.as_str();
    if sql.trim().is_empty() {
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
    let stmt = prepare_write(dialect, sql, mode, request.confirmed_target_name.as_deref())?;
    let count = stmt.script.len().max(1);

    let verify_access = || -> Result<(), ApiError> {
        registry.driver_for_lease(&lease)?;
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

        Ok(())
    };
    verify_access()?;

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
            request_hash: stmt.hash.clone(),
            target: stmt.target.clone(),
            before: Some(sealed_before),
            after: None,
            metadata: serde_json::json!({
                "kind": if count > 1 { "sql_script" } else if stmt.is_ddl { "sql_ddl" } else { "sql_write" },
                "statementKind": format!("{:?}", stmt.kind),
                "statementCount": count,
                "engine": format!("{:?}", cfg.engine),
            }),
            status: AuditStatus::Pending,
        })
        .map_err(ApiError::from)?;
    audit_sink.flush().map_err(ApiError::from)?;

    let started = Instant::now();
    let exec_result =
        run_write_transaction(driver.as_ref(), &lease, sql, &stmt, &limit, verify_access).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let (rows_affected, statements) = match exec_result {
        Ok(res) => res,
        Err(mut err) => {
            if stmt.is_ddl && err.code == ErrorCode::CommitOutcomeUnknown {
                err.details.get_or_insert_with(|| serde_json::json!({}))["isDdl"] = true.into();
            }
            return Err(write_outcome::failed(
                audit_sink,
                &audit_id,
                lease.generation.0,
                err,
            ));
        }
    };

    let after_bytes = serde_json::to_vec(&serde_json::json!({
        "rowsAffected": rows_affected,
        "elapsedMs": elapsed_ms,
        "statementKind": stmt.kind,
    }))
    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    write_outcome::finish(
        audit_sink,
        &audit_id,
        lease.generation.0,
        &after_bytes,
        false,
    )?;
    let message = if count > 1 {
        format!("已提交 {count} 条语句，影响 {rows_affected} 行 ({elapsed_ms} ms)")
    } else if stmt.is_ddl {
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
        statements,
    })
}

#[derive(Debug, Clone)]
pub(super) struct StructuredDbError {
    pub navicat_message: String,
    pub db_code: Option<String>,
    pub sql_state: Option<String>,
    pub hint: Option<String>,
    pub raw_error: String,
    pub legacy_message: String,
}

impl StructuredDbError {
    pub(super) fn from_mysql_sqlx(error: sqlx::Error) -> Self {
        let raw_error = error.to_string();
        if let Some(my) = error
            .as_database_error()
            .and_then(|e| e.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>())
        {
            let number = my.number();
            let db_msg = my.message().trim();
            let navicat_message = format!("{number} - {db_msg}");
            let hint = match number {
                3140 => Some(
                    "JSON 格式无效，请检查引号转义，或使用 JSON_OBJECT / JSON_ARRAY 构造值。"
                        .to_string(),
                ),
                1452 => Some(
                    "外键找不到对应的父记录。请先写入父表，按实际主键关联，不要假设自增 ID 连续。"
                        .to_string(),
                ),
                1062 => Some("主键或唯一键重复，请检查已有记录或脚本中的重复值。".to_string()),
                1146 => Some("目标表不存在，请确认当前选中的数据库与表名拼写。".to_string()),
                1054 => Some("列不存在，请检查字段名拼写或表结构。".to_string()),
                1064 => Some("SQL 语法错误，请检查报错位置附近的关键字、引号与分号。".to_string()),
                1406 => Some("写入内容超出列长度限制，请检查字段定义或缩短值长度。".to_string()),
                1366 => Some("字段值类型或字符集不匹配，请检查数据类型与编码。".to_string()),
                _ => None,
            };
            let legacy_message = match &hint {
                Some(h) => format!("{h} {raw_error}"),
                None => raw_error.clone(),
            };
            return Self {
                navicat_message,
                db_code: Some(number.to_string()),
                sql_state: my.code().map(|c| c.to_string()),
                hint,
                raw_error,
                legacy_message,
            };
        }
        Self {
            navicat_message: raw_error.clone(),
            db_code: None,
            sql_state: None,
            hint: None,
            raw_error: raw_error.clone(),
            legacy_message: raw_error,
        }
    }

    pub(super) fn from_postgres_sqlx(error: sqlx::Error) -> Self {
        let raw_error = error.to_string();
        if let Some(pg) = error
            .as_database_error()
            .and_then(|e| e.try_downcast_ref::<sqlx::postgres::PgDatabaseError>())
        {
            let code = pg.code().to_string();
            let db_msg = pg.message().trim();
            let navicat_message = match pg.detail().map(str::trim).filter(|d| !d.is_empty()) {
                Some(detail) => format!("ERROR: {db_msg}\nDETAIL: {detail}"),
                None => format!("ERROR: {db_msg}"),
            };
            let hint = pg
                .hint()
                .map(str::trim)
                .filter(|h| !h.is_empty())
                .map(str::to_string)
                .or_else(|| match code.as_str() {
                    "23505" => {
                        Some("主键或唯一约束冲突，请检查已有记录或脚本中的重复值。".to_string())
                    }
                    "23503" => Some("外键约束冲突，请确认关联父表记录已存在。".to_string()),
                    "22P02" => {
                        Some("字段输入格式或数据类型无效，请检查字面量与类型转换。".to_string())
                    }
                    "42P01" => Some("目标表或视图不存在，请确认当前 Schema 与表名。".to_string()),
                    "42703" => Some("列不存在，请检查字段名拼写或大小写引号。".to_string()),
                    "42601" => Some("SQL 语法错误，请检查报错位置附近的语法结构。".to_string()),
                    _ => None,
                });
            return Self {
                navicat_message,
                db_code: Some(code.clone()),
                sql_state: Some(code),
                hint,
                raw_error: raw_error.clone(),
                legacy_message: raw_error,
            };
        }
        Self {
            navicat_message: raw_error.clone(),
            db_code: None,
            sql_state: None,
            hint: None,
            raw_error: raw_error.clone(),
            legacy_message: raw_error,
        }
    }

    pub(super) fn from_sqlite(error: rusqlite::Error) -> Self {
        let raw_error = error.to_string();
        let (db_code, navicat_message) = match &error {
            rusqlite::Error::SqliteFailure(ffi, msg) => {
                let code = ffi.extended_code.to_string();
                let clean = msg
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| raw_error.clone());
                (Some(code), clean)
            }
            _ => (None, raw_error.clone()),
        };
        Self {
            navicat_message,
            db_code,
            sql_state: None,
            hint: None,
            raw_error: raw_error.clone(),
            legacy_message: raw_error,
        }
    }

    pub(super) fn to_api_error_details(&self, rolled_back: bool) -> serde_json::Value {
        serde_json::json!({
            "navicatMessage": self.navicat_message,
            "dbCode": self.db_code,
            "sqlState": self.sql_state,
            "hint": self.hint,
            "rawError": self.raw_error,
            "rolledBack": rolled_back,
        })
    }
}

/// Run all fragments on one connection. Discard unfinished remote transactions
/// on interruption; MySQL DDL is never part of a script.
async fn run_write_transaction(
    driver: &EngineDriver,
    lease: &ConnectionLease,
    sql: &str,
    plan: &WritePlan,
    limit: &WriteLimit<'_>,
    verify_access: impl Fn() -> Result<(), ApiError>,
) -> Result<(u64, Vec<SqlStatementExecutionDto>), ApiError> {
    enum Tx {
        Sqlite(Connection),
        Postgres(RemoteTx<sqlx::Postgres>),
        Mysql(RemoteTx<sqlx::MySql>),
    }
    let is_ddl = plan.is_ddl;
    let script = &plan.script;
    let total_started = Instant::now();
    let closed = || ApiError::new(ErrorCode::ConnectionClosed, "SQL connection pool closed");
    let begin_error = |e: sqlx::Error| ApiError::new(ErrorCode::ConnectionFailed, e.to_string());
    let mut tx = match driver {
        EngineDriver::Sqlite(_) => {
            let db_path = driver.sqlite_db_path(lease).map_err(ApiError::from)?;
            let conn = Connection::open(db_path)
                .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
            conn.busy_timeout(Duration::from_secs(5))
                .and_then(|_| conn.execute_batch("BEGIN IMMEDIATE"))
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            Tx::Sqlite(conn)
        }
        EngineDriver::Postgres(pg) => {
            let pool = pg.query_pool(&lease.conn_id).ok_or_else(closed)?;
            Tx::Postgres(RemoteTx::begin(&pool).await.map_err(begin_error)?)
        }
        EngineDriver::Mysql(my) => {
            let pool = my.query_pool(&lease.conn_id).ok_or_else(closed)?;
            if is_ddl {
                let ddl_started = Instant::now();
                let mut conn = pool.acquire().await.map_err(begin_error)?;
                return write_outcome::implicit_ddl(&mut conn, sql, 0)
                    .await
                    .map(|done| {
                        let affected = done.rows_affected();
                        let query_time_ms = ddl_started.elapsed().as_millis() as u64;
                        let stmts = vec![SqlStatementExecutionDto {
                            index: 1,
                            start_line: Some(1),
                            sql: sql.to_string(),
                            status: "ok".to_string(),
                            rows_affected: affected,
                            query_time_ms,
                            message: "OK".to_string(),
                            hint: None,
                            db_code: None,
                            sql_state: None,
                            raw_error: None,
                        }];
                        (affected, stmts)
                    });
            }
            let mut tx = RemoteTx::begin(&pool).await.map_err(begin_error)?;
            if script.is_empty() {
                super::write_limit::check_mysql_table(&mut tx, plan.kind, plan.target.as_ref())
                    .await?;
            } else {
                let mut checked = std::collections::HashSet::new();
                for part in script {
                    let target = part.target_objects.first();
                    if checked.insert(target.map(|t| (&t.schema, &t.name))) {
                        super::write_limit::check_mysql_table(&mut tx, part.kind, target).await?;
                    }
                }
            }
            Tx::Mysql(tx)
        }
    };

    let mut rows = 0u64;
    let mut executed_statements: Vec<SqlStatementExecutionDto> =
        Vec::with_capacity(script.len().max(1));
    for index in 0..script.len().max(1) {
        let part = script.get(index);
        let text = part.map_or(sql, |s| s.sql.as_str());
        let stmt_started = Instant::now();
        let result = match &mut tx {
            Tx::Sqlite(conn) => conn
                .execute(text, [])
                .map(|n| n as u64)
                .map_err(StructuredDbError::from_sqlite),
            Tx::Postgres(conn) => {
                let res = if part.is_some() {
                    sqlx::query(text)
                        .persistent(false)
                        .execute(&mut **conn)
                        .await
                } else {
                    sqlx::Executor::execute(&mut **conn, text).await
                };
                res.map(|done| done.rows_affected())
                    .map_err(StructuredDbError::from_postgres_sqlx)
            }
            Tx::Mysql(conn) => {
                let res = if part.is_some() {
                    sqlx::query(text)
                        .persistent(false)
                        .execute(&mut **conn)
                        .await
                } else {
                    sqlx::Executor::execute(&mut **conn, text).await
                };
                res.map(|done| done.rows_affected())
                    .map_err(StructuredDbError::from_mysql_sqlx)
            }
        };
        let stmt_elapsed_ms = stmt_started.elapsed().as_millis() as u64;
        match result {
            Ok(n) => {
                rows = rows.saturating_add(n);
                executed_statements.push(SqlStatementExecutionDto {
                    index: index + 1,
                    start_line: part.map(|s| s.start_line),
                    sql: text.to_string(),
                    status: "ok".to_string(),
                    rows_affected: n,
                    query_time_ms: stmt_elapsed_ms,
                    message: if is_ddl {
                        "OK".to_string()
                    } else {
                        format!("Affected rows: {n}")
                    },
                    hint: None,
                    db_code: None,
                    sql_state: None,
                    raw_error: None,
                });
            }
            Err(structured) => {
                let rollback = match tx {
                    Tx::Sqlite(conn) => conn.execute_batch("ROLLBACK").map_err(|e| e.to_string()),
                    Tx::Postgres(tx) => tx.rollback().await.map_err(|e| e.to_string()),
                    Tx::Mysql(tx) => tx.rollback().await.map_err(|e| e.to_string()),
                };
                let rolled_back = rollback.is_ok();
                let status = match rollback {
                    Ok(()) => "事务已回滚".to_string(),
                    Err(e) => format!("无法确认回滚结果：{e}"),
                };
                let location = part.map_or_else(
                    || "SQL".to_string(),
                    |s| format!("第 {} 条语句（脚本第 {} 行）", s.index + 1, s.start_line),
                );
                executed_statements.push(SqlStatementExecutionDto {
                    index: index + 1,
                    start_line: part.map(|s| s.start_line),
                    sql: text.to_string(),
                    status: "error".to_string(),
                    rows_affected: 0,
                    query_time_ms: stmt_elapsed_ms,
                    message: structured.navicat_message.clone(),
                    hint: structured.hint.clone(),
                    db_code: structured.db_code.clone(),
                    sql_state: structured.sql_state.clone(),
                    raw_error: Some(structured.raw_error.clone()),
                });
                return Err(ApiError::new(
                    ErrorCode::InvalidSql,
                    format!(
                        "{location}执行失败，{status}。{}",
                        structured.legacy_message
                    ),
                )
                .with_details(serde_json::json!({
                    "navicatMessage": structured.navicat_message,
                    "dbCode": structured.db_code,
                    "sqlState": structured.sql_state,
                    "hint": structured.hint,
                    "rawError": structured.raw_error,
                    "rolledBack": rolled_back,
                    "rollbackNote": status,
                    "failedStatementIndex": index + 1,
                    "failedLine": part.map(|s| s.start_line),
                    "queryTimeMs": stmt_elapsed_ms,
                    "totalElapsedMs": total_started.elapsed().as_millis() as u64,
                    "statements": executed_statements,
                })));
            }
        }
    }
    if !is_ddl && limit.exceeded(rows) {
        let decision = match verify_access() {
            Ok(()) => limit
                .confirm(rows, false)
                .await
                .and_then(|_| verify_access()),
            Err(e) => Err(e),
        };
        if let Err(err) = decision {
            let rolled_back = match tx {
                Tx::Sqlite(conn) => conn.execute_batch("ROLLBACK").is_ok(),
                Tx::Postgres(tx) => tx.rollback().await.is_ok(),
                Tx::Mysql(tx) => tx.rollback().await.is_ok(),
            };
            return Err(if rolled_back {
                err
            } else {
                write_outcome::unknown("rollback")
            });
        }
    }
    match tx {
        Tx::Sqlite(conn) => conn
            .execute_batch("COMMIT")
            .map_err(|e| ApiError::new(ErrorCode::Internal, format!("COMMIT 失败：{e}")))?,
        Tx::Postgres(tx) => tx.commit().await?,
        Tx::Mysql(tx) => tx.commit().await?,
    }
    Ok((rows, executed_statements))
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
    Ok(analyze_sql_for_console(
        dialect,
        &request.sql,
        cfg.read_only,
    ))
}

#[tauri::command]
pub fn sql_analyze(
    registry: State<'_, Arc<ConnectionRegistry>>,
    request: SqlAnalyzeRequest,
) -> Result<SqlAnalyzeResponse, ApiError> {
    analyze_sql_with_registry(registry.as_ref(), &request)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn sql_execute_write(
    window: WebviewWindow,
    registry: State<'_, Arc<ConnectionRegistry>>,
    transactions: State<'_, Arc<SqlTransactionManager>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    request: SqlExecuteWriteRequest,
    mode: Option<SqlWriteMode>,
    on_confirm: Channel<WritePrompt>,
) -> Result<SqlExecuteWriteResponse, ApiError> {
    let mode = mode.unwrap_or_default();
    if mode == SqlWriteMode::Script
        && transactions
            .status(&request.conn_id, request.generation, &request.owner_id)
            .active
    {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "手动事务中请逐条执行。要整段运行，请先提交或回滚当前事务。",
        ));
    }
    execute_with_limit(
        window.label(),
        registry.as_ref(),
        capabilities.as_ref(),
        audit_store.as_ref(),
        request,
        mode,
        WriteLimit::desktop(&window, on_confirm),
    )
    .await
}
