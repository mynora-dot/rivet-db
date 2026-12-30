use super::write_outcome::{self, RemoteTx};
use crate::api::protocol_v1::{ApiError, ErrorCode, ValueEnvelopeV2};
use crate::api::transfer::ExportMaskMode;
use crate::commands::transaction::{SqlTransactionManager, SqlTxStatusResponse};
use crate::commands::transfer::{
    envelope_to_sql_literal, quote_ident_for_engine, ActiveTransferSummary, RuntimeExportRoot,
    TransferTaskRegistry,
};
use crate::drivers::lease::ConnectionRegistry;
use crate::drivers::{
    ColumnMeta, ConnectionGeneration, ConnectionLease, EngineDriver, EngineKind, RivetDriver,
};
use crate::security::audit::{
    hash_audit_field, redact_log_message, AuditAction, AuditRecordInput, AuditSink, AuditStatus,
};
use crate::security::capability::{CapabilityScope, CapabilityStore};
use crate::security::masking::{
    CustomPiiRule, DefaultMaskingPolicy, MaskAction, MaskingContext, MaskingPolicy, OwnedRow,
    PiiClass,
};
use crate::security::sql_guard::{
    redact_sql_literals, DefaultSqlGuard, QualifiedName, SqlDialect, SqlExecutionMode, SqlGuard,
    SqlGuardRequest, StatementKind,
};
use crate::sqlite::{open_readonly_worker_conn, value_ref_to_envelope_v2};
use crate::storage::audit_store::{
    AuditListFilter, AuditListPage, AuditRecordDetail, SqliteAuditStore,
};
use crate::storage::meta::{MetaStore, PiiRuleRecord};
use crate::storage::paths::{AtomicTempFile, ScopedFilePurpose, ScopedFileRegistry};
use crate::tasks::{ActiveTaskSummary, TaskManager};
use chrono::Utc;
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use sqlx::{Column, Executor, Row, TypeInfo};
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{State, WebviewWindow};
use uuid::Uuid;

// ============================================================================
// 1. Logical Backup & Transactional Restore DTOs
// ============================================================================

fn default_true() -> bool {
    true
}

fn default_masked() -> ExportMaskMode {
    ExportMaskMode::Masked
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupRequest {
    #[serde(default)]
    pub task_id: Option<String>,
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub destination_handle: String,
    /// Empty means back up all user tables in the active/default schema.
    #[serde(default)]
    pub tables: Vec<String>,
    #[serde(default = "default_true")]
    pub include_schema: bool,
    #[serde(default = "default_true")]
    pub include_data: bool,
    #[serde(default)]
    pub drop_if_exists: bool,
    #[serde(default = "default_masked")]
    pub mask_mode: ExportMaskMode,
    #[serde(default)]
    pub write_capability: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupResult {
    pub task_id: String,
    pub engine: EngineKind,
    pub tables_backed_up: usize,
    pub rows_written: usize,
    pub bytes_written: u64,
    pub mask_mode: ExportMaskMode,
    pub cancelled: bool,
    pub destination_path: Option<String>,
    pub audit_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestorePreviewRequest {
    pub conn_id: String,
    pub generation: u64,
    pub source_handle: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestorePreviewResponse {
    pub engine: EngineKind,
    pub statement_count: usize,
    pub ddl_count: usize,
    pub dml_count: usize,
    pub dangerous_count: usize,
    pub target_tables: Vec<String>,
    pub warnings: Vec<String>,
    pub requires_confirmation: bool,
    pub confirmation_target: String,
    pub requires_write_capability: bool,
    pub sample_statements: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreExecuteRequest {
    #[serde(default)]
    pub task_id: Option<String>,
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub source_handle: String,
    #[serde(default)]
    pub write_capability: Option<String>,
    #[serde(default)]
    pub confirmed_target_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreExecuteResponse {
    pub task_id: String,
    pub statements_executed: usize,
    pub rows_affected: u64,
    pub cancelled: bool,
    pub audit_id: String,
    pub message: String,
}

// ============================================================================
// 2. PII Rules DTOs & Live Masking Sync
// ============================================================================

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiiRuleSaveRequest {
    #[serde(default)]
    pub conn_id: Option<String>,
    pub table_name: String,
    pub column_name: String,
    pub pii_class: PiiClass,
    #[serde(default = "default_mask_strategy")]
    pub mask_strategy: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_mask_strategy() -> String {
    "default".to_string()
}

pub fn pii_class_to_db_str(class: PiiClass) -> &'static str {
    match class {
        PiiClass::None => "none",
        PiiClass::Email => "email",
        PiiClass::Phone => "phone",
        PiiClass::Token => "token",
        PiiClass::Secret => "secret",
        PiiClass::Identity => "identity",
        PiiClass::StructuredJson => "structuredJson",
    }
}

pub fn pii_class_from_db_str(raw: &str) -> PiiClass {
    match raw.trim().to_ascii_lowercase().as_str() {
        "email" => PiiClass::Email,
        "phone" => PiiClass::Phone,
        "token" => PiiClass::Token,
        "secret" => PiiClass::Secret,
        "identity" => PiiClass::Identity,
        "structuredjson" | "structured_json" | "json" => PiiClass::StructuredJson,
        _ => PiiClass::None,
    }
}

/// Synchronizes all persisted `pii_rules` from `MetaStore` into `DefaultMaskingPolicy`.
pub fn sync_pii_rules_to_masking(
    meta: &MetaStore,
    masking: &DefaultMaskingPolicy,
) -> Result<usize, ApiError> {
    let records = meta.list_pii_rules(None).map_err(ApiError::from)?;
    let rules: Vec<CustomPiiRule> = records
        .into_iter()
        .map(|r| CustomPiiRule {
            id: r.id,
            connection_id: r.connection_id,
            table_name: r.table_name,
            column_name: r.column_name,
            pii_class: pii_class_from_db_str(&r.pii_class),
            mask_strategy: r.mask_strategy,
            enabled: r.enabled,
        })
        .collect();
    let count = rules.len();
    masking.set_custom_rules(rules);
    Ok(count)
}

pub fn save_pii_rule_with_stores(
    meta: &MetaStore,
    masking: &DefaultMaskingPolicy,
    request: PiiRuleSaveRequest,
) -> Result<PiiRuleRecord, ApiError> {
    let table_name = request.table_name.trim();
    let column_name = request.column_name.trim();
    if table_name.is_empty() || column_name.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "tableName and columnName must be non-empty",
        ));
    }
    if request.pii_class == PiiClass::None {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "piiClass must be one of email, phone, token, secret, identity, or structuredJson",
        ));
    }
    let conn_id = request
        .conn_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let strategy = request.mask_strategy.trim();
    let strategy = if strategy.is_empty() {
        "default"
    } else {
        strategy
    };
    let rec = meta
        .upsert_pii_rule(
            conn_id,
            table_name,
            column_name,
            pii_class_to_db_str(request.pii_class),
            strategy,
            request.enabled,
        )
        .map_err(ApiError::from)?;
    let _ = sync_pii_rules_to_masking(meta, masking)?;
    Ok(rec)
}

pub fn delete_pii_rule_with_stores(
    meta: &MetaStore,
    masking: &DefaultMaskingPolicy,
    id: &str,
) -> Result<(), ApiError> {
    meta.delete_pii_rule(id).map_err(ApiError::from)?;
    let _ = sync_pii_rules_to_masking(meta, masking)?;
    Ok(())
}

// ============================================================================
// 3. Activity Monitor & Session Cancellation DTOs
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerSessionInfo {
    pub session_id: String,
    pub user: String,
    pub database: Option<String>,
    pub state: String,
    pub wait_event: Option<String>,
    pub blocking_pids: Vec<String>,
    pub duration_secs: Option<u64>,
    pub query_redacted: String,
    pub is_long_running: bool,
    pub cancellable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineMetricItem {
    pub key: String,
    pub label: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySnapshotResponse {
    pub conn_id: String,
    pub generation: u64,
    pub engine: EngineKind,
    pub captured_at: String,
    pub local_query_tasks: Vec<ActiveTaskSummary>,
    pub local_transfer_tasks: Vec<ActiveTransferSummary>,
    pub local_transactions: Vec<SqlTxStatusResponse>,
    pub server_sessions: Vec<ServerSessionInfo>,
    pub engine_metrics: Vec<EngineMetricItem>,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ActivityCancelTargetKind {
    LocalQueryTask,
    LocalTransferTask,
    LocalTransaction,
    ServerSession,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityCancelRequest {
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub target_kind: ActivityCancelTargetKind,
    pub target_id: String,
    #[serde(default)]
    pub write_capability: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityCancelResponse {
    pub cancelled: bool,
    pub status: String,
    pub message: String,
    pub audit_id: Option<String>,
}

// ============================================================================
// 4. SQL Script Statement Splitter (Backup/Restore safe)
// ============================================================================

fn dialect_for_engine(engine: EngineKind) -> SqlDialect {
    match engine {
        EngineKind::Sqlite => SqlDialect::Sqlite,
        EngineKind::Postgres => SqlDialect::Postgres,
        EngineKind::Mysql => SqlDialect::Mysql,
    }
}

/// Splits a multi-statement SQL backup script into individual executable statements while
/// respecting single-quoted strings, double-quoted / backtick identifiers, `--` line comments,
/// `/* ... */` block comments, and PostgreSQL `$tag$...$tag$` dollar-quoted blocks.
pub fn split_sql_script(sql: &str) -> Vec<String> {
    split_statements(sql, None, usize::MAX)
}

fn sqlite_trigger(sql: &str) -> bool {
    let mut words = sql.split_whitespace();
    words
        .next()
        .is_some_and(|word| word.eq_ignore_ascii_case("create"))
        && words
            .next()
            .is_some_and(|word| word.eq_ignore_ascii_case("trigger"))
}

fn split_statements(sql: &str, engine: Option<EngineKind>, limit: usize) -> Vec<String> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut start = 0usize;
    let mut out = Vec::new();

    let mut in_single = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    let mut dollar_tag: Option<String> = None;

    while i < len {
        let b = bytes[i];
        let next = if i + 1 < len {
            Some(bytes[i + 1])
        } else {
            None
        };

        if in_line_comment {
            if b == b'\n' || (engine == Some(EngineKind::Postgres) && b == b'\r') {
                in_line_comment = false;
            }
            i += 1;
            continue;
        }
        if in_block_comment {
            if b == b'*' && next == Some(b'/') {
                in_block_comment = false;
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        if let Some(ref tag) = dollar_tag {
            if bytes[i..].starts_with(tag.as_bytes()) {
                i += tag.len();
                dollar_tag = None;
                continue;
            }
            i += 1;
            continue;
        }
        if in_single {
            if b == b'\'' {
                if next == Some(b'\'') {
                    i += 2;
                    continue;
                }
                in_single = false;
            } else if engine != Some(EngineKind::Sqlite) && b == b'\\' && next.is_some() {
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if in_double {
            if b == b'"' {
                if next == Some(b'"') {
                    i += 2;
                    continue;
                }
                in_double = false;
            }
            i += 1;
            continue;
        }
        if in_backtick {
            if b == b'`' {
                if next == Some(b'`') {
                    i += 2;
                    continue;
                }
                in_backtick = false;
            }
            i += 1;
            continue;
        }

        // Not inside any quote/comment
        if engine == Some(EngineKind::Mysql) && b == b'#' {
            in_line_comment = true;
            i += 1;
            continue;
        }
        if b == b'-'
            && next == Some(b'-')
            && (engine != Some(EngineKind::Mysql)
                || crate::security::sql_guard::dash_comment(
                    SqlDialect::Mysql,
                    bytes.get(i + 2).copied().map(char::from),
                ))
        {
            in_line_comment = true;
            i += 2;
            continue;
        }
        if b == b'/' && next == Some(b'*') {
            in_block_comment = true;
            i += 2;
            continue;
        }
        if b == b'\'' {
            in_single = true;
            i += 1;
            continue;
        }
        if b == b'"' {
            in_double = true;
            i += 1;
            continue;
        }
        if b == b'`' {
            in_backtick = true;
            i += 1;
            continue;
        }
        if b == b'$' && matches!(engine, None | Some(EngineKind::Postgres)) {
            // Check for PostgreSQL dollar-quote delimiter: $$ or $tag$
            if let Some(rest) = sql.get(i + 1..) {
                if let Some(end_rel) = rest.find('$') {
                    let tag_inner = &rest[..end_rel];
                    if tag_inner.is_empty()
                        || tag_inner
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || c == b'_')
                    {
                        let full_tag = format!("${tag_inner}$");
                        i += full_tag.len();
                        dollar_tag = Some(full_tag);
                        continue;
                    }
                }
            }
        }
        if b == b';' {
            let candidate = strip_leading_sql_comments(&sql[start..i]).trim();
            if !candidate.is_empty() {
                if engine == Some(EngineKind::Sqlite) && sqlite_trigger(candidate) {
                    let sql = std::ffi::CString::new(&sql[start..=i]);
                    // SAFETY: sqlite3_complete only reads the NUL-terminated string during the call.
                    if sql.is_ok_and(
                        |stmt| unsafe { rusqlite::ffi::sqlite3_complete(stmt.as_ptr()) } == 0,
                    ) {
                        i += 1;
                        continue;
                    }
                }
                out.push(candidate.to_string());
                if out.len() > limit {
                    return out;
                }
            }
            start = i + 1;
            i += 1;
            continue;
        }
        i += 1;
    }

    if start < len {
        let tail = strip_leading_sql_comments(&sql[start..]).trim();
        if !tail.is_empty() {
            out.push(tail.to_string());
        }
    }
    out
}

fn strip_leading_sql_comments(mut s: &str) -> &str {
    loop {
        s = s.trim_start();
        if s.starts_with("--") {
            if let Some(nl) = s.find('\n') {
                s = &s[nl + 1..];
                continue;
            }
            return "";
        }
        if s.starts_with("/*") {
            if let Some(end) = s.find("*/") {
                s = &s[end + 2..];
                continue;
            }
            return "";
        }
        return s;
    }
}

fn is_outer_tx_control_statement(stmt: &str) -> bool {
    let upper = stmt.trim().to_ascii_uppercase();
    upper == "BEGIN"
        || upper == "BEGIN TRANSACTION"
        || upper == "BEGIN IMMEDIATE"
        || upper == "START TRANSACTION"
        || upper == "COMMIT"
        || upper == "COMMIT TRANSACTION"
        || upper == "END"
        || upper == "END TRANSACTION"
}

fn extract_target_table_hint(stmt: &str) -> Option<String> {
    let tokens: Vec<&str> = stmt.split_whitespace().collect();
    if tokens.len() < 3 {
        return None;
    }
    let k0 = tokens[0].to_ascii_uppercase();
    let k1 = tokens[1].to_ascii_uppercase();
    let raw = if (k0 == "CREATE" || k0 == "DROP" || k0 == "ALTER") && k1 == "TABLE" {
        let mut idx = 2;
        if tokens
            .get(idx)
            .map(|s| s.eq_ignore_ascii_case("IF"))
            .unwrap_or(false)
        {
            // IF NOT EXISTS or IF EXISTS
            idx += 1;
            if tokens
                .get(idx)
                .map(|s| s.eq_ignore_ascii_case("NOT"))
                .unwrap_or(false)
            {
                idx += 1;
            }
            if tokens
                .get(idx)
                .map(|s| s.eq_ignore_ascii_case("EXISTS"))
                .unwrap_or(false)
            {
                idx += 1;
            }
        }
        tokens.get(idx).copied()
    } else if (k0 == "INSERT" && k1 == "INTO") || (k0 == "DELETE" && k1 == "FROM") {
        tokens.get(2).copied()
    } else if k0 == "TRUNCATE" {
        if k1 == "TABLE" {
            tokens.get(2).copied()
        } else {
            tokens.get(1).copied()
        }
    } else {
        None
    };

    raw.map(|t| {
        let before_paren = t.split('(').next().unwrap_or(t);
        before_paren
            .trim_matches(|c| matches!(c, '"' | '`' | '[' | ']' | ';'))
            .to_string()
    })
    .filter(|s| !s.is_empty())
}

// ============================================================================
// 5. Logical Backup Core Implementation
// ============================================================================

fn ensure_lossless_backup_cell(val: &ValueEnvelopeV2) -> Result<(), ApiError> {
    if let ValueEnvelopeV2::Blob {
        byte_len,
        preview_hex,
        truncated,
    } = val
    {
        if *truncated || (preview_hex.len() / 2) as u64 != *byte_len {
            return Err(ApiError::new(
                ErrorCode::PrecisionLoss,
                format!(
                    "refusing to back up truncated BLOB ({} of {} bytes present)",
                    preview_hex.len() / 2,
                    byte_len
                ),
            ));
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn execute_logical_backup_with_stores(
    window_label: &str,
    registry: &ConnectionRegistry,
    capabilities: &dyn CapabilityStore,
    masking: &DefaultMaskingPolicy,
    audit_sink: &dyn AuditSink,
    scoped_files: &ScopedFileRegistry,
    transfers: &TransferTaskRegistry,
    request: BackupRequest,
) -> Result<BackupResult, ApiError> {
    if !request.include_schema && !request.include_data {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "at least one of includeSchema or includeData must be true",
        ));
    }

    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let cfg = registry.get_config(&lease.conn_id)?;
    let driver = registry.driver_for_lease(&lease)?;

    if cfg.engine != EngineKind::Sqlite && (request.include_schema || request.drop_if_exists) {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "服务端数据库仅支持数据快照，结构与完整备份请使用数据库原生工具",
        ));
    }
    // Validate single-use ExportDestination handle
    let scoped_dest = scoped_files.take_handle_for(
        &request.destination_handle,
        ScopedFilePurpose::ExportDestination,
    )?;

    // Enforce unmasked backup WriteCapability BEFORE touching DB or audit
    let unmasked_authorized = match request.mask_mode {
        ExportMaskMode::Masked => false,
        ExportMaskMode::UnmaskedAuthorized => {
            let token = request.write_capability.as_deref().ok_or_else(|| {
                ApiError::new(
                    ErrorCode::PiiRevealDenied,
                    "unmasked logical backup requires an active WriteCapability with export_unmasked scope",
                )
            })?;
            capabilities
                .verify_token(
                    token,
                    &lease,
                    &request.owner_id,
                    window_label,
                    CapabilityScope {
                        export_unmasked: true,
                        ..Default::default()
                    },
                )
                .map_err(ApiError::from)?;
            true
        }
    };

    let audit_id = Uuid::new_v4().to_string();
    let intent_bytes = serde_json::to_vec(&serde_json::json!({
        "operation": "logical_backup",
        "engine": cfg.engine,
        "tables": request.tables,
        "includeSchema": request.include_schema,
        "includeData": request.include_data,
        "dropIfExists": request.drop_if_exists,
        "maskMode": request.mask_mode,
    }))
    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let request_hash = hash_audit_field(&String::from_utf8_lossy(&intent_bytes));
    let before_sealed = audit_sink
        .seal_payload(&intent_bytes)
        .map_err(ApiError::from)?;

    audit_sink
        .append(AuditRecordInput {
            audit_id: audit_id.clone(),
            conn_id: request.conn_id.clone(),
            generation: request.generation,
            owner_id_hash: hash_audit_field(&request.owner_id),
            action: AuditAction::Export,
            request_hash,
            target: Some(QualifiedName {
                schema: cfg.default_schema.clone(),
                name: cfg.database.clone(),
            }),
            before: Some(before_sealed),
            after: None,
            metadata: serde_json::json!({
                "operation": "logical_backup",
                "engine": cfg.engine,
                "maskMode": request.mask_mode,
                "includeSchema": request.include_schema,
                "includeData": request.include_data,
            }),
            status: AuditStatus::Pending,
        })
        .map_err(ApiError::from)?;
    audit_sink.flush().map_err(ApiError::from)?;

    let registration = transfers.start(request.task_id.as_deref(), "backup", &request.conn_id)?;
    let task_id = registration.id.clone();
    let cancel_flag = registration.flag.clone();
    let run_res: Result<(usize, usize, u64, bool, Option<String>), ApiError> = match driver.as_ref()
    {
        EngineDriver::Sqlite(_) => {
            let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
            let req_c = request.clone();
            let scoped_c = scoped_dest.clone();
            let cancel_c = Arc::clone(&cancel_flag);
            let mask_rules = masking.list_custom_rules();
            tokio::task::spawn_blocking(move || {
                let local_masking = DefaultMaskingPolicy::new();
                local_masking.set_custom_rules(mask_rules);
                run_sqlite_logical_backup(
                    &db_path,
                    &scoped_c,
                    &local_masking,
                    &req_c,
                    unmasked_authorized,
                    &cancel_c,
                )
            })
            .await
            .map_err(|e| {
                ApiError::new(ErrorCode::Internal, format!("backup worker panicked: {e}"))
            })?
        }
        EngineDriver::Postgres(pg) => {
            run_pg_logical_backup(
                pg,
                &lease,
                &scoped_dest,
                masking,
                &request,
                unmasked_authorized,
                &cancel_flag,
            )
            .await
        }
        EngineDriver::Mysql(my) => {
            run_mysql_logical_backup(
                my,
                &lease,
                &scoped_dest,
                masking,
                &request,
                unmasked_authorized,
                &cancel_flag,
            )
            .await
        }
    };

    match run_res {
        Ok((tables_backed_up, rows_written, bytes_written, cancelled, destination_path)) => {
            let after_bytes = serde_json::to_vec(&serde_json::json!({
                "operation": "logical_backup",
                "tablesBackedUp": tables_backed_up,
                "rowsWritten": rows_written,
                "bytesWritten": bytes_written,
                "cancelled": cancelled,
            }))
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            let after_sealed = audit_sink
                .seal_payload(&after_bytes)
                .map_err(ApiError::from)?;
            let final_status = if cancelled {
                AuditStatus::Failed
            } else {
                AuditStatus::Committed
            };
            let _ = audit_sink.update_status(&audit_id, final_status, Some(after_sealed));
            let _ = audit_sink.flush();

            Ok(BackupResult {
                task_id,
                engine: cfg.engine,
                tables_backed_up,
                rows_written,
                bytes_written,
                mask_mode: request.mask_mode,
                cancelled,
                destination_path,
                audit_id,
            })
        }
        Err(err) => {
            let after_bytes = serde_json::to_vec(&serde_json::json!({
                "operation": "logical_backup",
                "error": redact_log_message(&err.message),
            }))
            .unwrap_or_default();
            let after_sealed = audit_sink.seal_payload(&after_bytes).ok();
            let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, after_sealed);
            let _ = audit_sink.flush();
            Err(err)
        }
    }
}

fn run_sqlite_logical_backup(
    db_path: &Path,
    scoped_dest: &crate::storage::paths::ScopedExportPath,
    masking: &DefaultMaskingPolicy,
    request: &BackupRequest,
    unmasked_authorized: bool,
    cancel_flag: &AtomicBool,
) -> Result<(usize, usize, u64, bool, Option<String>), ApiError> {
    let conn = open_readonly_worker_conn(db_path)
        .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;

    conn.execute_batch("BEGIN")
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    // Discover user tables in sqlite_master
    let mut table_defs: Vec<(String, String)> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT name, sql FROM sqlite_master
                 WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
                 ORDER BY name ASC",
            )
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
        for r in rows {
            table_defs.push(r.map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?);
        }
    }

    let filter_set: BTreeSet<String> = request
        .tables
        .iter()
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    if !filter_set.is_empty() {
        table_defs.retain(|(name, _)| filter_set.contains(&name.to_ascii_lowercase()));
    }

    let selected_names: BTreeSet<String> = table_defs
        .iter()
        .map(|(n, _)| n.to_ascii_lowercase())
        .collect();

    let mut tmp = AtomicTempFile::create(scoped_dest)?;
    let mut bytes_written: u64 = 0;
    let mut rows_written: usize = 0;

    let mut write_str = |tmp_file: &mut AtomicTempFile, text: &str| -> Result<(), ApiError> {
        tmp_file.write_all_bytes(text.as_bytes())?;
        bytes_written += text.len() as u64;
        Ok(())
    };

    let header = format!(
        "-- Rivet DB Logical Backup (SQLite)\n-- Generated: {}\n-- MaskMode: {:?}\n-- Tables: {}\nPRAGMA foreign_keys = OFF;\nBEGIN TRANSACTION;\n\n",
        Utc::now().to_rfc3339(),
        request.mask_mode,
        table_defs.len()
    );
    write_str(&mut tmp, &header)?;

    for (table_name, create_sql) in &table_defs {
        if cancel_flag.load(Ordering::SeqCst) {
            drop(tmp);
            return Ok((table_defs.len(), rows_written, bytes_written, true, None));
        }

        let q_table = quote_ident_for_engine(EngineKind::Sqlite, table_name)?;
        if request.include_schema {
            if request.drop_if_exists {
                write_str(&mut tmp, &format!("DROP TABLE IF EXISTS {q_table};\n"))?;
            }
            let ddl = create_sql.trim().trim_end_matches(';');
            write_str(&mut tmp, &format!("{ddl};\n"))?;
        }

        if request.include_data {
            let select_sql = format!("SELECT * FROM {q_table}");
            let decl_by_col =
                crate::drivers::sqlite::collect_sqlite_declared_types_for_sql(&conn, &select_sql);
            let mut stmt = conn
                .prepare(&select_sql)
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            let col_count = stmt.column_count();
            let columns: Vec<ColumnMeta> = (0..col_count)
                .map(|idx| {
                    let name = stmt.column_name(idx).unwrap_or("col").to_string();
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
            let col_list = columns
                .iter()
                .map(|c| quote_ident_for_engine(EngineKind::Sqlite, &c.name))
                .collect::<Result<Vec<_>, _>>()?
                .join(", ");

            let mask_ctx = MaskingContext {
                conn_id: request.conn_id.clone(),
                table_name: Some(table_name.clone()),
                row_key: None,
                owner_id: request.owner_id.clone(),
                action: MaskAction::Export,
                reveal_token: None,
                export_unmasked_authorized: unmasked_authorized,
            };

            let mut rows_iter = stmt
                .query([])
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            while let Some(row) = rows_iter
                .next()
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?
            {
                if rows_written % 100 == 0 && cancel_flag.load(Ordering::SeqCst) {
                    drop(tmp);
                    return Ok((table_defs.len(), rows_written, bytes_written, true, None));
                }
                let mut cells = Vec::with_capacity(col_decls.len());
                for (idx, decl) in col_decls.iter().enumerate() {
                    let vr = row
                        .get_ref(idx)
                        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
                    let env = value_ref_to_envelope_v2(vr, decl.as_deref());
                    ensure_lossless_backup_cell(&env)?;
                    cells.push(env);
                }
                let safe_row = masking
                    .apply(
                        &mask_ctx,
                        OwnedRow {
                            columns: columns.clone(),
                            cells,
                        },
                    )
                    .map_err(ApiError::from)?;
                let vals = safe_row
                    .cells
                    .iter()
                    .map(|c| envelope_to_sql_literal(EngineKind::Sqlite, c))
                    .collect::<Vec<_>>()
                    .join(", ");
                write_str(
                    &mut tmp,
                    &format!("INSERT INTO {q_table} ({col_list}) VALUES ({vals});\n"),
                )?;
                rows_written += 1;
            }
        }
        write_str(&mut tmp, "\n")?;
    }

    // Secondary objects (indexes, triggers, views) when schema is included
    if request.include_schema {
        let mut stmt = conn
            .prepare(
                "SELECT type, tbl_name, sql FROM sqlite_master
                 WHERE type IN ('index', 'trigger', 'view')
                   AND name NOT LIKE 'sqlite_%'
                   AND sql IS NOT NULL
                 ORDER BY CASE type WHEN 'index' THEN 1 WHEN 'trigger' THEN 2 ELSE 3 END, name ASC",
            )
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
        let objs = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
        for obj in objs {
            let (kind, tbl_name, ddl) =
                obj.map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            if kind != "view"
                && !filter_set.is_empty()
                && !selected_names.contains(&tbl_name.to_ascii_lowercase())
            {
                continue;
            }
            if kind == "view" && !filter_set.is_empty() {
                continue;
            }
            let clean = ddl.trim().trim_end_matches(';');
            write_str(&mut tmp, &format!("{clean};\n"))?;
        }
    }

    write_str(&mut tmp, "COMMIT;\nPRAGMA foreign_keys = ON;\n")?;

    if cancel_flag.load(Ordering::SeqCst) {
        drop(tmp);
        return Ok((table_defs.len(), rows_written, bytes_written, true, None));
    }

    let final_path = publish_backup(tmp, EngineKind::Sqlite, cancel_flag)?;
    Ok((
        table_defs.len(),
        rows_written,
        bytes_written,
        final_path.is_none(),
        final_path,
    ))
}

async fn run_pg_logical_backup(
    pg: &crate::drivers::postgres::PostgresDriver,
    lease: &ConnectionLease,
    scoped_dest: &crate::storage::paths::ScopedExportPath,
    masking: &DefaultMaskingPolicy,
    request: &BackupRequest,
    unmasked_authorized: bool,
    cancel_flag: &AtomicBool,
) -> Result<(usize, usize, u64, bool, Option<String>), ApiError> {
    let snapshot = pg
        .schema_snapshot(lease.clone())
        .await
        .map_err(ApiError::from)?;
    let filter_set: BTreeSet<String> = request
        .tables
        .iter()
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    let target_tables: Vec<_> = snapshot
        .tables
        .into_iter()
        .filter(|t| filter_set.is_empty() || filter_set.contains(&t.name.to_ascii_lowercase()))
        .collect();

    let pool = pg.query_pool(&lease.conn_id).ok_or_else(|| {
        ApiError::new(
            ErrorCode::ConnectionClosed,
            format!("PostgreSQL pool closed for '{}'", lease.conn_id),
        )
    })?;

    let mut conn = pool
        .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .await
        .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
    let mut tmp = AtomicTempFile::create(scoped_dest)?;
    let mut bytes_written: u64 = 0;
    let mut rows_written: usize = 0;

    let header = format!(
        "-- Rivet DB Logical Backup (PostgreSQL)\n-- Generated: {}\n-- MaskMode: {:?}\n-- Tables: {}\nBEGIN;\n\n",
        Utc::now().to_rfc3339(),
        request.mask_mode,
        target_tables.len()
    );
    tmp.write_all_bytes(header.as_bytes())?;
    bytes_written += header.len() as u64;

    for table in &target_tables {
        if cancel_flag.load(Ordering::SeqCst) {
            drop(tmp);
            return Ok((target_tables.len(), rows_written, bytes_written, true, None));
        }

        let q_tbl = match &table.schema {
            Some(sch) => format!(
                "{}.{}",
                quote_ident_for_engine(EngineKind::Postgres, sch)?,
                quote_ident_for_engine(EngineKind::Postgres, &table.name)?
            ),
            None => quote_ident_for_engine(EngineKind::Postgres, &table.name)?,
        };

        if request.include_data {
            let select_sql = format!("SELECT * FROM {q_tbl}");
            let mask_ctx = MaskingContext {
                conn_id: request.conn_id.clone(),
                table_name: Some(table.name.clone()),
                row_key: None,
                owner_id: request.owner_id.clone(),
                action: MaskAction::Export,
                reveal_token: None,
                export_unmasked_authorized: unmasked_authorized,
            };

            let mut columns: Vec<ColumnMeta> = Vec::new();
            let mut col_list = String::new();
            let mut stream = sqlx::query(&select_sql).fetch(&mut *conn);
            while let Some(row) = stream
                .try_next()
                .await
                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?
            {
                if cancel_flag.load(Ordering::SeqCst) {
                    drop(stream);
                    drop(tmp);
                    return Ok((target_tables.len(), rows_written, bytes_written, true, None));
                }
                if columns.is_empty() {
                    columns = row
                        .columns()
                        .iter()
                        .map(|c| ColumnMeta {
                            name: c.name().to_string(),
                            data_type: c.type_info().name().to_string(),
                            nullable: true,
                            is_primary_key: false,
                        })
                        .collect();
                    col_list = columns
                        .iter()
                        .map(|c| quote_ident_for_engine(EngineKind::Postgres, &c.name))
                        .collect::<Result<Vec<_>, _>>()?
                        .join(", ");
                }
                let mut cells = Vec::with_capacity(columns.len());
                for idx in 0..columns.len() {
                    let env = crate::drivers::postgres::pg_row_value_to_envelope_v2(&row, idx)
                        .map_err(ApiError::from)?;
                    ensure_lossless_backup_cell(&env)?;
                    cells.push(env);
                }
                let safe_row = masking
                    .apply(
                        &mask_ctx,
                        OwnedRow {
                            columns: columns.clone(),
                            cells,
                        },
                    )
                    .map_err(ApiError::from)?;
                let vals = safe_row
                    .cells
                    .iter()
                    .map(|c| envelope_to_sql_literal(EngineKind::Postgres, c))
                    .collect::<Vec<_>>()
                    .join(", ");
                let line = format!("INSERT INTO {q_tbl} ({col_list}) VALUES ({vals});\n");
                tmp.write_all_bytes(line.as_bytes())?;
                bytes_written += line.len() as u64;
                rows_written += 1;
            }
        }
        tmp.write_all_bytes(b"\n")?;
        bytes_written += 1;
    }

    conn.commit()
        .await
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let footer = "COMMIT;\n";
    tmp.write_all_bytes(footer.as_bytes())?;
    bytes_written += footer.len() as u64;

    let final_path = publish_backup(tmp, EngineKind::Postgres, cancel_flag)?;
    Ok((
        target_tables.len(),
        rows_written,
        bytes_written,
        final_path.is_none(),
        final_path,
    ))
}

async fn run_mysql_logical_backup(
    my: &crate::drivers::mysql::MysqlDriver,
    lease: &ConnectionLease,
    scoped_dest: &crate::storage::paths::ScopedExportPath,
    masking: &DefaultMaskingPolicy,
    request: &BackupRequest,
    unmasked_authorized: bool,
    cancel_flag: &AtomicBool,
) -> Result<(usize, usize, u64, bool, Option<String>), ApiError> {
    let snapshot = my
        .schema_snapshot(lease.clone())
        .await
        .map_err(ApiError::from)?;
    let filter_set: BTreeSet<String> = request
        .tables
        .iter()
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    let target_tables: Vec<_> = snapshot
        .tables
        .into_iter()
        .filter(|t| filter_set.is_empty() || filter_set.contains(&t.name.to_ascii_lowercase()))
        .collect();

    let pool = my.query_pool(&lease.conn_id).ok_or_else(|| {
        ApiError::new(
            ErrorCode::ConnectionClosed,
            format!("MySQL pool closed for '{}'", lease.conn_id),
        )
    })?;

    let mut conn = pool
        .begin_with("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY")
        .await
        .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
    let mut tmp = AtomicTempFile::create(scoped_dest)?;
    let mut bytes_written: u64 = 0;
    let mut rows_written: usize = 0;

    let header = format!(
        "-- Rivet DB Logical Backup (MySQL)\n-- Generated: {}\n-- MaskMode: {:?}\n-- Tables: {}\nSTART TRANSACTION;\n\n",
        Utc::now().to_rfc3339(),
        request.mask_mode,
        target_tables.len()
    );
    tmp.write_all_bytes(header.as_bytes())?;
    bytes_written += header.len() as u64;

    for table in &target_tables {
        if cancel_flag.load(Ordering::SeqCst) {
            drop(tmp);
            return Ok((target_tables.len(), rows_written, bytes_written, true, None));
        }

        let q_tbl = match &table.schema {
            Some(sch) => format!(
                "{}.{}",
                quote_ident_for_engine(EngineKind::Mysql, sch)?,
                quote_ident_for_engine(EngineKind::Mysql, &table.name)?
            ),
            None => quote_ident_for_engine(EngineKind::Mysql, &table.name)?,
        };

        if request.include_data {
            let select_sql = format!("SELECT * FROM {q_tbl}");
            let mask_ctx = MaskingContext {
                conn_id: request.conn_id.clone(),
                table_name: Some(table.name.clone()),
                row_key: None,
                owner_id: request.owner_id.clone(),
                action: MaskAction::Export,
                reveal_token: None,
                export_unmasked_authorized: unmasked_authorized,
            };

            let mut columns: Vec<ColumnMeta> = Vec::new();
            let mut col_list = String::new();
            let mut stream = sqlx::query(&select_sql).fetch(&mut *conn);
            while let Some(row) = stream
                .try_next()
                .await
                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?
            {
                if cancel_flag.load(Ordering::SeqCst) {
                    drop(stream);
                    drop(tmp);
                    return Ok((target_tables.len(), rows_written, bytes_written, true, None));
                }
                if columns.is_empty() {
                    columns = row
                        .columns()
                        .iter()
                        .map(|c| ColumnMeta {
                            name: c.name().to_string(),
                            data_type: c.type_info().name().to_string(),
                            nullable: true,
                            is_primary_key: false,
                        })
                        .collect();
                    col_list = columns
                        .iter()
                        .map(|c| quote_ident_for_engine(EngineKind::Mysql, &c.name))
                        .collect::<Result<Vec<_>, _>>()?
                        .join(", ");
                }
                let mut cells = Vec::with_capacity(columns.len());
                for idx in 0..columns.len() {
                    let env = crate::drivers::mysql::mysql_row_value_to_envelope_v2(&row, idx)
                        .map_err(ApiError::from)?;
                    ensure_lossless_backup_cell(&env)?;
                    cells.push(env);
                }
                let safe_row = masking
                    .apply(
                        &mask_ctx,
                        OwnedRow {
                            columns: columns.clone(),
                            cells,
                        },
                    )
                    .map_err(ApiError::from)?;
                let vals = safe_row
                    .cells
                    .iter()
                    .map(|c| envelope_to_sql_literal(EngineKind::Mysql, c))
                    .collect::<Vec<_>>()
                    .join(", ");
                let line = format!("INSERT INTO {q_tbl} ({col_list}) VALUES ({vals});\n");
                tmp.write_all_bytes(line.as_bytes())?;
                bytes_written += line.len() as u64;
                rows_written += 1;
            }
        }
        tmp.write_all_bytes(b"\n")?;
        bytes_written += 1;
    }

    conn.commit()
        .await
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let footer = "COMMIT;\n";
    tmp.write_all_bytes(footer.as_bytes())?;
    bytes_written += footer.len() as u64;

    let final_path = publish_backup(tmp, EngineKind::Mysql, cancel_flag)?;
    Ok((
        target_tables.len(),
        rows_written,
        bytes_written,
        final_path.is_none(),
        final_path,
    ))
}

// ============================================================================
// 6. Logical Restore Preview & Transactional Execution
// ============================================================================

// Both file creation and restore use these budgets. Count statements before allocating
// an unbounded plan, including outer transaction wrappers and legacy one-row INSERTs.
const MAX_RESTORE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_RESTORE_STATEMENTS: usize = 250_000;

fn read_restore_file(path: &Path) -> Result<String, ApiError> {
    use std::io::Read;
    let mut content = String::new();
    let size = std::fs::File::open(path)
        .and_then(|file| {
            file.take(MAX_RESTORE_BYTES + 1)
                .read_to_string(&mut content)
        })
        .map_err(|e| {
            ApiError::new(
                ErrorCode::ImportParseFailed,
                format!("读取恢复脚本失败: {e}"),
            )
        })?;
    if size as u64 > MAX_RESTORE_BYTES {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "脚本超过 64 MiB，请分表处理",
        ));
    }
    Ok(content)
}

fn publish_backup(
    mut tmp: AtomicTempFile,
    engine: EngineKind,
    cancel: &AtomicBool,
) -> Result<Option<String>, ApiError> {
    tmp.flush_for_validation()?;
    let content = read_restore_file(tmp.temp_path())?;
    analyze_restore_script(engine, "backup", false, &content)?;
    if cancel.load(Ordering::SeqCst) {
        return Ok(None);
    }
    Ok(Some(tmp.commit()?.to_string_lossy().into_owned()))
}

fn analyze_restore_script(
    engine: EngineKind,
    conn_id: &str,
    read_only: bool,
    sql_content: &str,
) -> Result<(Vec<String>, RestorePreviewResponse), ApiError> {
    let raw_stmts = split_statements(sql_content, Some(engine), MAX_RESTORE_STATEMENTS);
    if raw_stmts.len() > MAX_RESTORE_STATEMENTS {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "脚本超过 250,000 条语句，请拆分后恢复",
        ));
    }
    let executable: Vec<String> = raw_stmts
        .into_iter()
        .filter(|s| !is_outer_tx_control_statement(s))
        .collect();

    if executable.is_empty() {
        return Err(ApiError::new(
            ErrorCode::ImportParseFailed,
            "SQL backup file contains no executable statements",
        ));
    }
    let dialect = dialect_for_engine(engine);
    let mut ddl_count = 0usize;
    let mut dml_count = 0usize;
    let mut dangerous_count = 0usize;
    let mut target_tables = BTreeSet::new();
    let mut warnings = Vec::new();
    let mut sample_statements = Vec::new();

    for (idx, stmt) in executable.iter().enumerate() {
        let upper = stmt.trim().to_ascii_uppercase();
        let is_restore_pragma = engine == EngineKind::Sqlite
            && matches!(
                upper.as_str(),
                "PRAGMA FOREIGN_KEYS = OFF" | "PRAGMA FOREIGN_KEYS = ON"
            );

        if !is_restore_pragma {
            // sqlite3_complete established the outer boundary. The generic statement
            // classifier otherwise mistakes the trigger body's separators for separate
            // top-level operations. Keep the original SQL for execution and preview.
            let trigger = engine == EngineKind::Sqlite && sqlite_trigger(stmt);
            let classification = trigger.then(|| stmt.replace(';', " "));
            let analysis = DefaultSqlGuard
                .analyze(SqlGuardRequest {
                    dialect,
                    sql: classification.as_deref().unwrap_or(stmt),
                    mode: SqlExecutionMode::Ddl,
                    allow_multi_statement: false,
                })
                .map_err(|e| {
                    ApiError::new(
                        ErrorCode::SqlWriteBlocked,
                        format!("statement #{} blocked by SQL Guard: {}", idx + 1, e),
                    )
                })?;

            let stmt_meta = analysis.statements.first();
            if let Some(m) = stmt_meta {
                if engine == EngineKind::Mysql
                    && !matches!(
                        m.kind,
                        StatementKind::Insert | StatementKind::Update | StatementKind::Delete
                    )
                {
                    return Err(ApiError::new(
                        ErrorCode::SqlWriteBlocked,
                        format!(
                            "MySQL 恢复仅接受事务表的 INSERT、UPDATE、DELETE，第 {} 条语句不支持",
                            idx + 1
                        ),
                    ));
                }
                if matches!(
                    m.kind,
                    StatementKind::Transaction | StatementKind::Set | StatementKind::Pragma
                ) {
                    return Err(ApiError::new(
                        ErrorCode::SqlWriteBlocked,
                        "恢复脚本不能改变会话设置或事务状态",
                    ));
                }
                if m.is_ddl
                    || matches!(
                        m.kind,
                        StatementKind::Create | StatementKind::Alter | StatementKind::Drop
                    )
                {
                    ddl_count += 1;
                } else if matches!(
                    m.kind,
                    StatementKind::Insert
                        | StatementKind::Update
                        | StatementKind::Delete
                        | StatementKind::Truncate
                ) {
                    dml_count += 1;
                }
            }
            let is_dangerous = trigger
                || analysis.requires_confirmation
                || stmt_meta.map(|m| m.is_dangerous).unwrap_or(false)
                || upper.starts_with("DROP ")
                || upper.starts_with("TRUNCATE ")
                || upper.starts_with("DELETE ");
            if is_dangerous {
                dangerous_count += 1;
                if warnings.len() < 10 {
                    warnings.push(format!(
                        "语句 #{} 包含破坏性操作 ({})",
                        idx + 1,
                        stmt.split_whitespace()
                            .take(4)
                            .collect::<Vec<_>>()
                            .join(" ")
                    ));
                }
            }
        }

        if let Some(tbl) = extract_target_table_hint(stmt) {
            target_tables.insert(tbl);
        }
        if sample_statements.len() < 8 {
            let (redacted, _) = redact_sql_literals(dialect, stmt);
            let compact = if redacted.len() > 220 {
                format!("{}...", redacted.chars().take(220).collect::<String>())
            } else {
                redacted
            };
            sample_statements.push(compact);
        }
    }

    let preview = RestorePreviewResponse {
        engine,
        statement_count: executable.len(),
        ddl_count,
        dml_count,
        dangerous_count,
        target_tables: target_tables.into_iter().collect(),
        warnings,
        requires_confirmation: dangerous_count > 0,
        confirmation_target: conn_id.to_string(),
        requires_write_capability: read_only,
        sample_statements,
    };
    Ok((executable, preview))
}

pub fn preview_restore_with_stores(
    registry: &ConnectionRegistry,
    scoped_files: &ScopedFileRegistry,
    request: &RestorePreviewRequest,
) -> Result<RestorePreviewResponse, ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let _ = registry.driver_for_lease(&lease)?;
    let cfg = registry.get_config(&lease.conn_id)?;
    let scoped_src =
        scoped_files.resolve_handle_for(&request.source_handle, ScopedFilePurpose::ImportSource)?;
    let content = read_restore_file(scoped_src.as_path())?;
    let (_, preview) = analyze_restore_script(cfg.engine, &lease.conn_id, cfg.read_only, &content)?;
    Ok(preview)
}

#[allow(clippy::too_many_arguments)]
pub async fn execute_restore_with_stores(
    window_label: &str,
    registry: &ConnectionRegistry,
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    scoped_files: &ScopedFileRegistry,
    transfers: &TransferTaskRegistry,
    request: RestoreExecuteRequest,
) -> Result<RestoreExecuteResponse, ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let cfg = registry.get_config(&lease.conn_id)?;
    let driver = registry.driver_for_lease(&lease)?;

    // Enforce PROD/read-only WriteCapability BEFORE consuming handle or running statements
    if cfg.read_only {
        let token = request.write_capability.as_deref().ok_or_else(|| {
            ApiError::new(
                ErrorCode::Forbidden,
                "restoring a SQL backup into a read-only/PROD connection requires an active WriteCapability",
            )
        })?;
        capabilities
            .verify_token(
                token,
                &lease,
                &request.owner_id,
                window_label,
                CapabilityScope {
                    import: true,
                    ddl: true,
                    sql_write: true,
                    ..Default::default()
                },
            )
            .map_err(ApiError::from)?;
    }

    // Peek file and analyze before consuming handle so confirmation mistakes can retry cleanly
    let scoped_src =
        scoped_files.resolve_handle_for(&request.source_handle, ScopedFilePurpose::ImportSource)?;
    let content = read_restore_file(scoped_src.as_path())?;

    let (statements, preview) =
        analyze_restore_script(cfg.engine, &lease.conn_id, cfg.read_only, &content)?;

    if preview.requires_confirmation {
        let confirmed = request
            .confirmed_target_name
            .as_deref()
            .map(str::trim)
            .unwrap_or("");
        if confirmed != preview.confirmation_target {
            return Err(ApiError::new(
                ErrorCode::SqlWriteBlocked,
                format!(
                    "SQL restore script contains {} destructive statements; type '{}' in confirmedTargetName to proceed",
                    preview.dangerous_count, preview.confirmation_target
                ),
            ));
        }
    }

    // Consume the single-use ImportSource handle now that pre-flight security gates passed
    let _ =
        scoped_files.take_handle_for(&request.source_handle, ScopedFilePurpose::ImportSource)?;

    let audit_id = Uuid::new_v4().to_string();
    let intent_bytes = serde_json::to_vec(&serde_json::json!({
        "operation": "logical_restore",
        "engine": cfg.engine,
        "statementCount": preview.statement_count,
        "ddlCount": preview.ddl_count,
        "dmlCount": preview.dml_count,
        "dangerousCount": preview.dangerous_count,
        "targetTables": preview.target_tables,
    }))
    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let request_hash = hash_audit_field(&String::from_utf8_lossy(&intent_bytes));
    let before_sealed = audit_sink
        .seal_payload(&intent_bytes)
        .map_err(ApiError::from)?;

    audit_sink
        .append(AuditRecordInput {
            audit_id: audit_id.clone(),
            conn_id: request.conn_id.clone(),
            generation: request.generation,
            owner_id_hash: hash_audit_field(&request.owner_id),
            action: AuditAction::Import,
            request_hash,
            target: Some(QualifiedName {
                schema: cfg.default_schema.clone(),
                name: cfg.database.clone(),
            }),
            before: Some(before_sealed),
            after: None,
            metadata: serde_json::json!({
                "operation": "logical_restore",
                "engine": cfg.engine,
                "statementCount": preview.statement_count,
                "dangerousCount": preview.dangerous_count,
            }),
            status: AuditStatus::Pending,
        })
        .map_err(ApiError::from)?;
    audit_sink.flush().map_err(ApiError::from)?;

    let registration = transfers.start(request.task_id.as_deref(), "restore", &request.conn_id)?;
    let task_id = registration.id.clone();
    let cancel_flag = registration.flag.clone();
    let exec_res: Result<(usize, u64, bool), ApiError> = match driver.as_ref() {
        EngineDriver::Sqlite(_) => {
            let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
            let cancel_c = Arc::clone(&cancel_flag);
            tokio::task::spawn_blocking(move || {
                let conn = rusqlite::Connection::open(&db_path)
                    .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
                let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
                // Separate PRAGMA foreign_keys directives outside the transaction (SQLite requires this)
                let has_fk_off = statements
                    .iter()
                    .any(|s| s.to_ascii_uppercase().contains("PRAGMA FOREIGN_KEYS = OFF"));
                if has_fk_off {
                    let _ = conn.execute_batch("PRAGMA foreign_keys = OFF;");
                }
                conn.execute_batch("BEGIN IMMEDIATE")
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;

                let mut executed = 0usize;
                let mut rows_affected = 0u64;
                for (idx, stmt) in statements.iter().enumerate() {
                    if cancel_c.load(Ordering::SeqCst) {
                        conn.execute_batch("ROLLBACK")
                            .map_err(|_| ApiError::new(ErrorCode::Internal, "未能确认回滚结果"))?;
                        if has_fk_off {
                            let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
                        }
                        return Ok((executed, rows_affected, true));
                    }
                    let upper = stmt.trim().to_ascii_uppercase();
                    if upper.starts_with("PRAGMA FOREIGN_KEYS") {
                        continue;
                    }
                    match conn.execute(stmt, []) {
                        Ok(n) => {
                            executed += 1;
                            rows_affected += n as u64;
                        }
                        Err(e) => {
                            conn.execute_batch("ROLLBACK").map_err(|_| {
                                ApiError::new(ErrorCode::Internal, "未能确认回滚结果")
                            })?;
                            if has_fk_off {
                                let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
                            }
                            return Err(ApiError::new(
                                ErrorCode::InvalidSql,
                                format!(
                                    "SQLite restore failed at statement #{} (rolled back): {}",
                                    idx + 1,
                                    redact_log_message(&e.to_string())
                                ),
                            ));
                        }
                    }
                }
                if has_fk_off
                    && conn
                        .prepare("PRAGMA foreign_key_check")
                        .and_then(|mut stmt| stmt.exists([]))
                        .map_err(|e| ApiError::new(ErrorCode::Conflict, e.to_string()))?
                {
                    return Err(ApiError::new(
                        ErrorCode::Conflict,
                        "恢复结果存在外键冲突，禁止提交",
                    ));
                }
                conn.execute_batch("COMMIT").map_err(|e| {
                    let _ = conn.execute_batch("ROLLBACK");
                    ApiError::new(
                        ErrorCode::Internal,
                        format!("SQLite restore COMMIT failed: {e}"),
                    )
                })?;
                if has_fk_off {
                    let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
                }
                Ok((executed, rows_affected, false))
            })
            .await
            .map_err(|e| {
                ApiError::new(ErrorCode::Internal, format!("restore worker panicked: {e}"))
            })?
        }
        EngineDriver::Postgres(pg) => {
            let pool = pg.query_pool(&lease.conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("PostgreSQL pool closed for '{}'", lease.conn_id),
                )
            })?;
            let mut tx = RemoteTx::begin(&pool)
                .await
                .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
            let mut executed = 0usize;
            let mut rows_affected = 0u64;
            for (idx, stmt) in statements.iter().enumerate() {
                if cancel_flag.load(Ordering::SeqCst) {
                    tx.rollback().await.map_err(|_| {
                        ApiError::new(
                            ErrorCode::Internal,
                            "恢复中断，未能确认回滚结果，请核对数据库",
                        )
                    })?;
                    let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, None);
                    return Ok(RestoreExecuteResponse {
                        task_id,
                        statements_executed: executed,
                        rows_affected,
                        cancelled: true,
                        audit_id,
                        message: "已取消恢复，已请求回滚，请核对目标表".into(),
                    });
                }
                match tx.execute(stmt.as_str()).await {
                    Ok(done) => {
                        executed += 1;
                        rows_affected += done.rows_affected();
                    }
                    Err(e) => {
                        tx.rollback().await.map_err(|_| {
                            ApiError::new(
                                ErrorCode::Internal,
                                "恢复中断，未能确认回滚结果，请核对数据库",
                            )
                        })?;
                        let after_bytes = serde_json::to_vec(&serde_json::json!({
                            "operation": "logical_restore",
                            "failedStatementIndex": idx + 1,
                            "error": redact_log_message(&e.to_string()),
                        }))
                        .unwrap_or_default();
                        let _ = audit_sink.update_status(
                            &audit_id,
                            AuditStatus::Failed,
                            audit_sink.seal_payload(&after_bytes).ok(),
                        );
                        return Err(ApiError::new(
                            ErrorCode::InvalidSql,
                            format!(
                                "PostgreSQL restore failed at statement #{} (rolled back): {}",
                                idx + 1,
                                redact_log_message(&e.to_string())
                            ),
                        ));
                    }
                }
            }
            tx.commit().await.map_err(|err| {
                write_outcome::failed(audit_sink, &audit_id, lease.generation.0, err)
            })?;
            Ok((executed, rows_affected, false))
        }
        EngineDriver::Mysql(my) => {
            let pool = my.query_pool(&lease.conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("MySQL pool closed for '{}'", lease.conn_id),
                )
            })?;
            let mut tx = RemoteTx::begin(&pool)
                .await
                .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
            let mut executed = 0usize;
            let mut rows_affected = 0u64;
            for (idx, stmt) in statements.iter().enumerate() {
                if cancel_flag.load(Ordering::SeqCst) {
                    tx.rollback().await.map_err(|_| {
                        ApiError::new(
                            ErrorCode::Internal,
                            "恢复中断，未能确认回滚结果，请核对数据库",
                        )
                    })?;
                    let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, None);
                    return Ok(RestoreExecuteResponse {
                        task_id,
                        statements_executed: executed,
                        rows_affected,
                        cancelled: true,
                        audit_id,
                        message: "已取消恢复，已请求回滚，请核对目标表".into(),
                    });
                }
                match tx.execute(stmt.as_str()).await {
                    Ok(done) => {
                        executed += 1;
                        rows_affected += done.rows_affected();
                    }
                    Err(e) => {
                        tx.rollback().await.map_err(|_| {
                            ApiError::new(
                                ErrorCode::Internal,
                                "恢复中断，未能确认回滚结果，请核对数据库",
                            )
                        })?;
                        let after_bytes = serde_json::to_vec(&serde_json::json!({
                            "operation": "logical_restore",
                            "failedStatementIndex": idx + 1,
                            "error": redact_log_message(&e.to_string()),
                        }))
                        .unwrap_or_default();
                        let _ = audit_sink.update_status(
                            &audit_id,
                            AuditStatus::Failed,
                            audit_sink.seal_payload(&after_bytes).ok(),
                        );
                        return Err(ApiError::new(
                            ErrorCode::InvalidSql,
                            format!(
                                "MySQL restore failed at statement #{} (verify target state): {}",
                                idx + 1,
                                redact_log_message(&e.to_string())
                            ),
                        ));
                    }
                }
            }
            tx.commit().await.map_err(|err| {
                write_outcome::failed(audit_sink, &audit_id, lease.generation.0, err)
            })?;
            Ok((executed, rows_affected, false))
        }
    };

    match exec_res {
        Ok((statements_executed, rows_affected, cancelled)) => {
            let after_bytes = serde_json::to_vec(&serde_json::json!({
                "operation": "logical_restore",
                "statementsExecuted": statements_executed,
                "rowsAffected": rows_affected,
                "cancelled": cancelled,
            }))
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            write_outcome::finish(
                audit_sink,
                &audit_id,
                lease.generation.0,
                &after_bytes,
                cancelled,
            )?;
            Ok(RestoreExecuteResponse {
                task_id,
                statements_executed,
                rows_affected,
                cancelled,
                audit_id,
                message: if cancelled {
                    "恢复已取消并完整回滚".into()
                } else {
                    format!("已原子恢复 {statements_executed} 条语句（影响 {rows_affected} 行）")
                },
            })
        }
        Err(err) => {
            let after_bytes = serde_json::to_vec(&serde_json::json!({
                "operation": "logical_restore",
                "error": redact_log_message(&err.message),
            }))
            .unwrap_or_default();
            let _ = audit_sink.update_status(
                &audit_id,
                AuditStatus::Failed,
                audit_sink.seal_payload(&after_bytes).ok(),
            );
            let _ = audit_sink.flush();
            Err(err)
        }
    }
}

// ============================================================================
// 7. Activity Monitor & Session Cancel Implementation
// ============================================================================

pub async fn capture_activity_snapshot_with_stores(
    registry: &ConnectionRegistry,
    task_manager: &TaskManager,
    transfers: &TransferTaskRegistry,
    tx_mgr: &SqlTransactionManager,
    conn_id: &str,
    generation: u64,
) -> Result<ActivitySnapshotResponse, ApiError> {
    let lease = ConnectionLease {
        conn_id: conn_id.to_string(),
        generation: ConnectionGeneration(generation),
    };
    let cfg = registry.get_config(&lease.conn_id)?;
    let driver = registry.driver_for_lease(&lease)?;

    let local_query_tasks = task_manager.list_active_tasks(Some(conn_id));
    let local_transfer_tasks = transfers.list_active(Some(conn_id));
    let local_transactions = tx_mgr.list_active_transactions(Some(conn_id));

    let mut server_sessions = Vec::new();
    let mut engine_metrics = Vec::new();
    let mut notes = Vec::new();

    match driver.as_ref() {
        EngineDriver::Sqlite(_) => {
            let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
            let metrics =
                tokio::task::spawn_blocking(move || -> Result<Vec<EngineMetricItem>, ApiError> {
                    let conn = open_readonly_worker_conn(&db_path)
                        .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
                    let journal_mode: String = conn
                        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
                        .unwrap_or_else(|_| "unknown".into());
                    let page_count: i64 = conn
                        .query_row("PRAGMA page_count", [], |r| r.get(0))
                        .unwrap_or(0);
                    let page_size: i64 = conn
                        .query_row("PRAGMA page_size", [], |r| r.get(0))
                        .unwrap_or(4096);
                    let freelist_count: i64 = conn
                        .query_row("PRAGMA freelist_count", [], |r| r.get(0))
                        .unwrap_or(0);
                    let busy_timeout: i64 = conn
                        .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
                        .unwrap_or(0);
                    let size_bytes = page_count.saturating_mul(page_size);
                    Ok(vec![
                        EngineMetricItem {
                            key: "journal_mode".into(),
                            label: "Journal 模式".into(),
                            value: journal_mode,
                        },
                        EngineMetricItem {
                            key: "db_size".into(),
                            label: "数据库体积".into(),
                            value: format!(
                                "{:.2} MiB ({page_count} 页)",
                                size_bytes as f64 / (1024.0 * 1024.0)
                            ),
                        },
                        EngineMetricItem {
                            key: "freelist".into(),
                            label: "空闲页数".into(),
                            value: freelist_count.to_string(),
                        },
                        EngineMetricItem {
                            key: "busy_timeout".into(),
                            label: "锁等待超时".into(),
                            value: format!("{busy_timeout} ms"),
                        },
                    ])
                })
                .await
                .map_err(|e| {
                    ApiError::new(
                        ErrorCode::Internal,
                        format!("activity worker panicked: {e}"),
                    )
                })??;
            engine_metrics = metrics;
            notes.push("SQLite 为本地嵌入式引擎，服务端进程列表为空；上方展示的是 Rivet 当前实时查询流、传输任务与显式事务会话。".into());
        }
        EngineDriver::Postgres(pg) => {
            if let Some(q_pool) = pg.query_pool(&lease.conn_id) {
                engine_metrics.push(EngineMetricItem {
                    key: "query_pool_size".into(),
                    label: "Query Pool 连接数".into(),
                    value: format!("{} (idle {})", q_pool.size(), q_pool.num_idle()),
                });
            }
            if let Some(c_pool) = pg.control_pool(&lease.conn_id) {
                engine_metrics.push(EngineMetricItem {
                    key: "control_pool_size".into(),
                    label: "Control Pool 连接数".into(),
                    value: format!("{} (idle {})", c_pool.size(), c_pool.num_idle()),
                });
                let rows = sqlx::query(
                    "SELECT pid::text AS pid,
                            COALESCE(usename, '') AS usename,
                            datname,
                            COALESCE(state, 'unknown') AS state,
                            CASE WHEN wait_event_type IS NOT NULL
                                 THEN wait_event_type || ':' || COALESCE(wait_event, '')
                                 ELSE NULL END AS wait_ev,
                            COALESCE(
                                array_to_string(pg_blocking_pids(pid), ','),
                                ''
                            ) AS blockers,
                            COALESCE(EXTRACT(EPOCH FROM (now() - COALESCE(query_start, xact_start, backend_start)))::bigint, 0) AS dur_secs,
                            COALESCE(query, '') AS query
                     FROM pg_stat_activity
                     WHERE datname = current_database()
                       AND pid <> pg_backend_pid()
                     ORDER BY dur_secs DESC
                     LIMIT 100",
                )
                .fetch_all(&c_pool)
                .await
                .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, redact_log_message(&e.to_string())))?;

                for row in rows {
                    let pid: String = row.try_get("pid").unwrap_or_default();
                    let user: String = row.try_get("usename").unwrap_or_default();
                    let database: Option<String> = row.try_get("datname").ok();
                    let state: String = row.try_get("state").unwrap_or_else(|_| "unknown".into());
                    let wait_event: Option<String> = row.try_get("wait_ev").ok().flatten();
                    let blockers_str: String = row.try_get("blockers").unwrap_or_default();
                    let blocking_pids: Vec<String> = blockers_str
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect();
                    let dur: i64 = row.try_get("dur_secs").unwrap_or(0);
                    let raw_query: String = row.try_get("query").unwrap_or_default();
                    let (query_redacted, _) = redact_sql_literals(SqlDialect::Postgres, &raw_query);
                    let duration_secs = u64::try_from(dur).ok();
                    let is_long_running = state != "idle" && duration_secs.unwrap_or(0) >= 5
                        || !blocking_pids.is_empty();
                    server_sessions.push(ServerSessionInfo {
                        session_id: pid,
                        user,
                        database,
                        state: state.clone(),
                        wait_event,
                        blocking_pids,
                        duration_secs,
                        query_redacted,
                        is_long_running,
                        cancellable: state != "idle",
                    });
                }
            }
        }
        EngineDriver::Mysql(my) => {
            if let Some(q_pool) = my.query_pool(&lease.conn_id) {
                engine_metrics.push(EngineMetricItem {
                    key: "query_pool_size".into(),
                    label: "Query Pool 连接数".into(),
                    value: format!("{} (idle {})", q_pool.size(), q_pool.num_idle()),
                });
            }
            if let Some(c_pool) = my.control_pool(&lease.conn_id) {
                engine_metrics.push(EngineMetricItem {
                    key: "control_pool_size".into(),
                    label: "Control Pool 连接数".into(),
                    value: format!("{} (idle {})", c_pool.size(), c_pool.num_idle()),
                });
                let rows = sqlx::query(
                    "SELECT CAST(ID AS CHAR) AS pid,
                            COALESCE(USER, '') AS usr,
                            DB AS db,
                            COALESCE(COMMAND, '') AS cmd,
                            COALESCE(STATE, '') AS st,
                            COALESCE(TIME, 0) AS dur_secs,
                            COALESCE(INFO, '') AS info
                     FROM information_schema.processlist
                     WHERE ID <> CONNECTION_ID()
                     ORDER BY TIME DESC
                     LIMIT 100",
                )
                .fetch_all(&c_pool)
                .await
                .map_err(|e| {
                    ApiError::new(
                        ErrorCode::ConnectionFailed,
                        redact_log_message(&e.to_string()),
                    )
                })?;

                for row in rows {
                    let pid: String = row.try_get("pid").unwrap_or_default();
                    let user: String = row.try_get("usr").unwrap_or_default();
                    let database: Option<String> = row.try_get("db").ok().flatten();
                    let cmd: String = row.try_get("cmd").unwrap_or_default();
                    let st: String = row.try_get("st").unwrap_or_default();
                    let dur: i64 = row.try_get("dur_secs").unwrap_or(0);
                    let raw_query: String = row.try_get("info").unwrap_or_default();
                    let (query_redacted, _) = redact_sql_literals(SqlDialect::Mysql, &raw_query);
                    let duration_secs = u64::try_from(dur).ok();
                    let state = if st.is_empty() {
                        cmd.clone()
                    } else {
                        format!("{cmd} ({st})")
                    };
                    let is_long_running =
                        !cmd.eq_ignore_ascii_case("Sleep") && duration_secs.unwrap_or(0) >= 5;
                    server_sessions.push(ServerSessionInfo {
                        session_id: pid,
                        user,
                        database,
                        state,
                        wait_event: if st.is_empty() { None } else { Some(st) },
                        blocking_pids: Vec::new(),
                        duration_secs,
                        query_redacted,
                        is_long_running,
                        cancellable: !cmd.eq_ignore_ascii_case("Sleep"),
                    });
                }
            }
        }
    }

    Ok(ActivitySnapshotResponse {
        conn_id: conn_id.to_string(),
        generation,
        engine: cfg.engine,
        captured_at: Utc::now().to_rfc3339(),
        local_query_tasks,
        local_transfer_tasks,
        local_transactions,
        server_sessions,
        engine_metrics,
        notes,
    })
}

#[allow(clippy::too_many_arguments)]
pub async fn cancel_activity_target_with_stores(
    window_label: &str,
    registry: &ConnectionRegistry,
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    task_manager: &TaskManager,
    transfers: &TransferTaskRegistry,
    tx_mgr: &SqlTransactionManager,
    request: ActivityCancelRequest,
) -> Result<ActivityCancelResponse, ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let cfg = registry.get_config(&lease.conn_id)?;
    let driver = registry.driver_for_lease(&lease)?;

    match request.target_kind {
        ActivityCancelTargetKind::LocalQueryTask => {
            let state = task_manager.cancel_task_for_window(
                window_label,
                &request.target_id,
                "cancelled from Activity Monitor",
            )?;
            Ok(ActivityCancelResponse {
                cancelled: matches!(state, crate::protocol::CancelState::Signaled),
                status: format!("{state:?}"),
                message: format!("查询任务 {} 取消状态: {state:?}", request.target_id),
                audit_id: None,
            })
        }
        ActivityCancelTargetKind::LocalTransferTask => {
            let ok = transfers.cancel(&request.target_id);
            Ok(ActivityCancelResponse {
                cancelled: ok,
                status: if ok { "Signaled" } else { "NotFound" }.into(),
                message: if ok {
                    format!("已向传输/备份任务 {} 发送取消信号", request.target_id)
                } else {
                    format!("任务 {} 已结束或不存在", request.target_id)
                },
                audit_id: None,
            })
        }
        ActivityCancelTargetKind::LocalTransaction => {
            let status = tx_mgr
                .rollback(crate::commands::transaction::SqlTxRollbackRequest {
                    conn_id: request.conn_id.clone(),
                    generation: request.generation,
                    owner_id: request.target_id.clone(),
                    savepoint: None,
                })
                .await?;
            Ok(ActivityCancelResponse {
                cancelled: !status.active,
                status: "RolledBack".into(),
                message: format!("已回滚显式事务会话（owner: {}）", request.target_id),
                audit_id: None,
            })
        }
        ActivityCancelTargetKind::ServerSession => {
            // Cancelling a remote DB server session on a PROD/read-only connection requires WriteCapability
            if cfg.read_only {
                let token = request.write_capability.as_deref().ok_or_else(|| {
                    ApiError::new(
                        ErrorCode::Forbidden,
                        "cancelling a remote server session on a PROD/read-only connection requires an active WriteCapability",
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

            let audit_id = Uuid::new_v4().to_string();
            let intent = serde_json::to_vec(&serde_json::json!({
                "operation": "activity_cancel_server_session",
                "engine": cfg.engine,
                "targetSessionId": request.target_id,
            }))
            .unwrap_or_default();
            let before_sealed = audit_sink.seal_payload(&intent).map_err(ApiError::from)?;
            audit_sink
                .append(AuditRecordInput {
                    audit_id: audit_id.clone(),
                    conn_id: request.conn_id.clone(),
                    generation: request.generation,
                    owner_id_hash: hash_audit_field(&request.owner_id),
                    action: AuditAction::Query,
                    request_hash: hash_audit_field(&request.target_id),
                    target: Some(QualifiedName {
                        schema: None,
                        name: format!("session:{}", request.target_id),
                    }),
                    before: Some(before_sealed),
                    after: None,
                    metadata: serde_json::json!({
                        "operation": "activity_cancel_server_session",
                        "targetSessionId": request.target_id,
                    }),
                    status: AuditStatus::Pending,
                })
                .map_err(ApiError::from)?;

            let cancel_outcome: Result<bool, ApiError> = match driver.as_ref() {
                EngineDriver::Postgres(pg) => {
                    let pid: i32 = request.target_id.trim().parse().map_err(|_| {
                        ApiError::new(
                            ErrorCode::InvalidRequest,
                            "PostgreSQL session pid must be a valid integer",
                        )
                    })?;
                    let c_pool = pg.control_pool(&lease.conn_id).ok_or_else(|| {
                        ApiError::new(
                            ErrorCode::ConnectionClosed,
                            "PostgreSQL control pool closed",
                        )
                    })?;
                    let signaled: bool = sqlx::query_scalar("SELECT pg_cancel_backend($1)")
                        .bind(pid)
                        .fetch_one(&c_pool)
                        .await
                        .map_err(|e| {
                            ApiError::new(
                                ErrorCode::CancelSignalFailed,
                                redact_log_message(&e.to_string()),
                            )
                        })?;
                    Ok(signaled)
                }
                EngineDriver::Mysql(my) => {
                    let pid: u64 = request.target_id.trim().parse().map_err(|_| {
                        ApiError::new(
                            ErrorCode::InvalidRequest,
                            "MySQL processlist ID must be a valid unsigned integer",
                        )
                    })?;
                    let c_pool = my.control_pool(&lease.conn_id).ok_or_else(|| {
                        ApiError::new(ErrorCode::ConnectionClosed, "MySQL control pool closed")
                    })?;
                    sqlx::query(&format!("KILL QUERY {pid}"))
                        .execute(&c_pool)
                        .await
                        .map_err(|e| {
                            ApiError::new(
                                ErrorCode::CancelSignalFailed,
                                redact_log_message(&e.to_string()),
                            )
                        })?;
                    Ok(true)
                }
                EngineDriver::Sqlite(_) => Err(ApiError::new(
                    ErrorCode::UnsupportedCapability,
                    "SQLite does not have remote server sessions; cancel local query tasks instead",
                )),
            };

            match cancel_outcome {
                Ok(signaled) => {
                    let _ = audit_sink.update_status(&audit_id, AuditStatus::Committed, None);
                    Ok(ActivityCancelResponse {
                        cancelled: signaled,
                        status: if signaled { "Signaled" } else { "NotSignaled" }.into(),
                        message: if signaled {
                            format!("已向服务端会话 {} 发送取消信号", request.target_id)
                        } else {
                            format!(
                                "服务端会话 {} 未响应取消信号（可能已结束或无权限）",
                                request.target_id
                            )
                        },
                        audit_id: Some(audit_id),
                    })
                }
                Err(err) => {
                    let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, None);
                    Err(err)
                }
            }
        }
    }
}

// ============================================================================
// 8. Tauri IPC Command Handlers
// ============================================================================

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn backup_start(
    window: WebviewWindow,
    registry: State<'_, Arc<ConnectionRegistry>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    masking: State<'_, Arc<DefaultMaskingPolicy>>,
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    scoped_files: State<'_, Arc<ScopedFileRegistry>>,
    _export_root: State<'_, Arc<RuntimeExportRoot>>,
    transfers: State<'_, Arc<TransferTaskRegistry>>,
    request: BackupRequest,
) -> Result<BackupResult, ApiError> {
    execute_logical_backup_with_stores(
        window.label(),
        registry.as_ref(),
        capabilities.as_ref(),
        masking.as_ref(),
        audit_store.as_ref(),
        scoped_files.as_ref(),
        transfers.as_ref(),
        request,
    )
    .await
}

#[tauri::command]
pub fn restore_preview(
    registry: State<'_, Arc<ConnectionRegistry>>,
    scoped_files: State<'_, Arc<ScopedFileRegistry>>,
    request: RestorePreviewRequest,
) -> Result<RestorePreviewResponse, ApiError> {
    preview_restore_with_stores(registry.as_ref(), scoped_files.as_ref(), &request)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn restore_execute(
    window: WebviewWindow,
    registry: State<'_, Arc<ConnectionRegistry>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    scoped_files: State<'_, Arc<ScopedFileRegistry>>,
    transfers: State<'_, Arc<TransferTaskRegistry>>,
    request: RestoreExecuteRequest,
) -> Result<RestoreExecuteResponse, ApiError> {
    execute_restore_with_stores(
        window.label(),
        registry.as_ref(),
        capabilities.as_ref(),
        audit_store.as_ref(),
        scoped_files.as_ref(),
        transfers.as_ref(),
        request,
    )
    .await
}

#[tauri::command]
pub fn audit_list(
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    filter: Option<AuditListFilter>,
) -> Result<AuditListPage, ApiError> {
    audit_store
        .list_records(&filter.unwrap_or_default())
        .map_err(ApiError::from)
}

#[tauri::command]
pub fn audit_detail(
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    audit_id: String,
) -> Result<AuditRecordDetail, ApiError> {
    audit_store
        .inspect_record(&audit_id)
        .map_err(ApiError::from)?
        .ok_or_else(|| {
            ApiError::new(
                ErrorCode::InvalidRequest,
                format!("audit record '{audit_id}' not found"),
            )
        })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuditExportFormat {
    Csv,
    Json,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditExportRequest {
    #[serde(default)]
    pub filter: AuditListFilter,
    pub format: AuditExportFormat,
    pub destination_handle: String,
    #[serde(default = "default_true")]
    pub verify_aead: bool,
    #[serde(default = "default_true")]
    pub include_redacted_previews: bool,
    #[serde(default)]
    pub max_records: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditExportResult {
    pub records_exported: usize,
    pub verified_count: usize,
    pub tampered_count: usize,
    pub bytes_written: u64,
    pub format: AuditExportFormat,
    pub destination_path: String,
}

fn escape_audit_csv_cell(raw: &str) -> String {
    if raw.contains(',') || raw.contains('"') || raw.contains('\n') || raw.contains('\r') {
        format!("\"{}\"", raw.replace('"', "\"\""))
    } else {
        raw.to_string()
    }
}

/// Exports filtered AEAD audit records into an atomic compliance report (CSV or JSON)
/// inside a single-use `ExportDestination` scoped handle.
/// Every exported preview is cryptographically AEAD-verified and strictly redacted
/// (NEVER exports raw key material or unredacted secrets/PII).
pub fn export_audit_report_with_stores(
    audit_store: &SqliteAuditStore,
    scoped_files: &ScopedFileRegistry,
    request: AuditExportRequest,
) -> Result<AuditExportResult, ApiError> {
    let scoped_dest = scoped_files.take_handle_for(
        &request.destination_handle,
        ScopedFilePurpose::ExportDestination,
    )?;

    let max_records = request.max_records.unwrap_or(5_000).clamp(1, 10_000);
    let mut all_rows = Vec::new();
    let mut offset = request.filter.offset.unwrap_or(0);
    let mut key_ref = audit_store.key_ref().to_string();

    while all_rows.len() < max_records {
        let batch_limit = (max_records - all_rows.len()).min(500);
        let page = audit_store
            .list_records(&AuditListFilter {
                conn_id: request.filter.conn_id.clone(),
                action: request.filter.action.clone(),
                status: request.filter.status.clone(),
                search: request.filter.search.clone(),
                limit: Some(batch_limit),
                offset: Some(offset),
            })
            .map_err(ApiError::from)?;
        key_ref = page.key_ref;
        let fetched = page.records.len();
        if fetched == 0 {
            break;
        }
        all_rows.extend(page.records);
        offset += fetched;
        if all_rows.len() >= page.total_count || fetched < batch_limit {
            break;
        }
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ExportedAuditRow {
        id: String,
        created_at: String,
        conn_id: Option<String>,
        generation: u64,
        action: String,
        status: String,
        target_object: Option<String>,
        owner_id_hash: String,
        request_hash: String,
        encryption_key_ref: Option<String>,
        integrity_verified: Option<bool>,
        verification_error: Option<String>,
        metadata_redacted: String,
        before_preview: Option<String>,
        after_preview: Option<String>,
        expires_at: Option<String>,
    }

    let mut verified_count = 0usize;
    let mut tampered_count = 0usize;
    let mut exported_rows = Vec::with_capacity(all_rows.len());

    for row in all_rows {
        let meta_safe = redact_log_message(&crate::security::masking::mask_json_string(
            &row.metadata_json,
        ));
        let (integrity_verified, verification_error, before_preview, after_preview) =
            if request.verify_aead || request.include_redacted_previews {
                if let Some(detail) = audit_store
                    .inspect_record(&row.id)
                    .map_err(ApiError::from)?
                {
                    if detail.integrity_verified {
                        verified_count += 1;
                    } else {
                        tampered_count += 1;
                    }
                    (
                        Some(detail.integrity_verified),
                        detail.verification_error,
                        if request.include_redacted_previews {
                            detail.before_preview
                        } else {
                            None
                        },
                        if request.include_redacted_previews {
                            detail.after_preview
                        } else {
                            None
                        },
                    )
                } else {
                    (None, None, None, None)
                }
            } else {
                (None, None, None, None)
            };

        exported_rows.push(ExportedAuditRow {
            id: row.id,
            created_at: row.created_at,
            conn_id: row.conn_id,
            generation: row.generation,
            action: row.action,
            status: row.status,
            target_object: row.target_object,
            owner_id_hash: row.owner_id_hash,
            request_hash: row.request_hash,
            encryption_key_ref: row.encryption_key_ref,
            integrity_verified,
            verification_error,
            metadata_redacted: meta_safe,
            before_preview,
            after_preview,
            expires_at: row.expires_at,
        });
    }

    let mut tmp = AtomicTempFile::create(&scoped_dest)?;
    let mut bytes_written: u64 = 0;

    match request.format {
        AuditExportFormat::Csv => {
            // UTF-8 BOM for seamless Excel opening
            tmp.write_all_bytes(&[0xEF, 0xBB, 0xBF])?;
            bytes_written += 3;
            let header = "id,createdAt,connId,generation,action,status,targetObject,ownerIdHash,requestHash,encryptionKeyRef,integrityVerified,verificationError,metadataRedacted,beforePreview,afterPreview,expiresAt\r\n";
            tmp.write_all_bytes(header.as_bytes())?;
            bytes_written += header.len() as u64;

            for r in &exported_rows {
                let fields = [
                    escape_audit_csv_cell(&r.id),
                    escape_audit_csv_cell(&r.created_at),
                    escape_audit_csv_cell(r.conn_id.as_deref().unwrap_or("")),
                    r.generation.to_string(),
                    escape_audit_csv_cell(&r.action),
                    escape_audit_csv_cell(&r.status),
                    escape_audit_csv_cell(r.target_object.as_deref().unwrap_or("")),
                    escape_audit_csv_cell(&r.owner_id_hash),
                    escape_audit_csv_cell(&r.request_hash),
                    escape_audit_csv_cell(r.encryption_key_ref.as_deref().unwrap_or("")),
                    escape_audit_csv_cell(match r.integrity_verified {
                        Some(true) => "VERIFIED",
                        Some(false) => "TAMPERED",
                        None => "SKIPPED",
                    }),
                    escape_audit_csv_cell(r.verification_error.as_deref().unwrap_or("")),
                    escape_audit_csv_cell(&r.metadata_redacted),
                    escape_audit_csv_cell(r.before_preview.as_deref().unwrap_or("")),
                    escape_audit_csv_cell(r.after_preview.as_deref().unwrap_or("")),
                    escape_audit_csv_cell(r.expires_at.as_deref().unwrap_or("")),
                ];
                let line = format!("{}\r\n", fields.join(","));
                tmp.write_all_bytes(line.as_bytes())?;
                bytes_written += line.len() as u64;
            }
        }
        AuditExportFormat::Json => {
            let report = serde_json::json!({
                "reportType": "rivet_aead_audit_compliance_report",
                "generatedAt": Utc::now().to_rfc3339(),
                "keyRef": key_ref,
                "verifyAead": request.verify_aead,
                "includeRedactedPreviews": request.include_redacted_previews,
                "summary": {
                    "recordsExported": exported_rows.len(),
                    "verifiedCount": verified_count,
                    "tamperedCount": tampered_count,
                },
                "records": exported_rows,
            });
            let json_bytes = serde_json::to_vec_pretty(&report)
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            tmp.write_all_bytes(&json_bytes)?;
            tmp.write_all_bytes(b"\n")?;
            bytes_written += (json_bytes.len() + 1) as u64;
        }
    }

    let final_path = tmp.commit()?;
    Ok(AuditExportResult {
        records_exported: exported_rows.len(),
        verified_count,
        tampered_count,
        bytes_written,
        format: request.format,
        destination_path: final_path.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
pub fn audit_export(
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    scoped_files: State<'_, Arc<ScopedFileRegistry>>,
    request: AuditExportRequest,
) -> Result<AuditExportResult, ApiError> {
    export_audit_report_with_stores(audit_store.as_ref(), scoped_files.as_ref(), request)
}

#[tauri::command]
pub fn pii_rule_list(
    meta: State<'_, Arc<MetaStore>>,
    conn_id: Option<String>,
) -> Result<Vec<PiiRuleRecord>, ApiError> {
    meta.list_pii_rules(conn_id.as_deref())
        .map_err(ApiError::from)
}

#[tauri::command]
pub fn pii_rule_save(
    meta: State<'_, Arc<MetaStore>>,
    masking: State<'_, Arc<DefaultMaskingPolicy>>,
    request: PiiRuleSaveRequest,
) -> Result<PiiRuleRecord, ApiError> {
    save_pii_rule_with_stores(meta.as_ref(), masking.as_ref(), request)
}

#[tauri::command]
pub fn pii_rule_delete(
    meta: State<'_, Arc<MetaStore>>,
    masking: State<'_, Arc<DefaultMaskingPolicy>>,
    id: String,
) -> Result<(), ApiError> {
    delete_pii_rule_with_stores(meta.as_ref(), masking.as_ref(), &id)
}

#[tauri::command]
pub async fn activity_snapshot(
    registry: State<'_, Arc<ConnectionRegistry>>,
    task_manager: State<'_, Arc<TaskManager>>,
    transfers: State<'_, Arc<TransferTaskRegistry>>,
    tx_mgr: State<'_, Arc<SqlTransactionManager>>,
    conn_id: String,
    generation: u64,
) -> Result<ActivitySnapshotResponse, ApiError> {
    capture_activity_snapshot_with_stores(
        registry.as_ref(),
        task_manager.as_ref(),
        transfers.as_ref(),
        tx_mgr.as_ref(),
        &conn_id,
        generation,
    )
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn activity_cancel_session(
    window: WebviewWindow,
    registry: State<'_, Arc<ConnectionRegistry>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    task_manager: State<'_, Arc<TaskManager>>,
    transfers: State<'_, Arc<TransferTaskRegistry>>,
    tx_mgr: State<'_, Arc<SqlTransactionManager>>,
    request: ActivityCancelRequest,
) -> Result<ActivityCancelResponse, ApiError> {
    cancel_activity_target_with_stores(
        window.label(),
        registry.as_ref(),
        capabilities.as_ref(),
        audit_store.as_ref(),
        task_manager.as_ref(),
        transfers.as_ref(),
        tx_mgr.as_ref(),
        request,
    )
    .await
}

#[cfg(test)]
mod restore_tests {
    use super::*;

    #[test]
    fn mysql_restore_rejects_implicit_commit_before_any_dml() {
        let analyze = |sql| analyze_restore_script(EngineKind::Mysql, "db", false, sql);
        assert!(analyze("START TRANSACTION; INSERT INTO t VALUES(1); COMMIT;").is_ok());
        for sql in [
            "INSERT INTO t VALUES(1); CREATE TABLE t2(id INT)",
            "TRUNCATE TABLE t",
            "SET FOREIGN_KEY_CHECKS = 0",
        ] {
            assert_eq!(analyze(sql).unwrap_err().code, ErrorCode::SqlWriteBlocked);
        }
    }

    #[test]
    fn sqlite_backup_preserves_trigger_body_and_trailing_backslashes() {
        let sql = r"INSERT INTO t VALUES ('a\'); CREATE TRIGGER trg AFTER INSERT ON t BEGIN INSERT INTO log VALUES ('中文;'); UPDATE t SET id=2; END;";
        let (statements, _) = analyze_restore_script(EngineKind::Sqlite, "db", false, sql).unwrap();
        assert_eq!(statements.len(), 2);
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t(id); CREATE TABLE log(note);")
            .unwrap();
        for stmt in statements {
            db.execute(&stmt, []).unwrap();
        }
        db.execute("INSERT INTO t VALUES (1)", []).unwrap();
        let note: String = db
            .query_row("SELECT note FROM log", [], |row| row.get(0))
            .unwrap();
        assert_eq!(note, "中文;");
    }
}
