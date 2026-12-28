use super::write_outcome::{self, RemoteTx};
use crate::api::protocol_v1::{ApiError, ErrorCode, ValueEnvelopeV2};
use crate::api::transfer::ExportMaskMode;
use crate::commands::transfer::{quote_ident_for_engine, TransferTaskRegistry};
use crate::drivers::lease::ConnectionRegistry;
use crate::drivers::value::compare_envelopes_v2;
use crate::drivers::{ColumnMeta, ConnectionGeneration, ConnectionLease, EngineDriver, EngineKind};
use crate::security::audit::{
    hash_audit_field, redact_log_message, AuditAction, AuditRecordInput, AuditSink, AuditStatus,
};
use crate::security::capability::{CapabilityScope, CapabilityStore};
use crate::security::masking::{
    DefaultMaskingPolicy, MaskAction, MaskingContext, MaskingPolicy, OwnedRow,
};
use crate::security::sql_guard::QualifiedName;
use crate::sqlite::{open_readonly_worker_conn, value_ref_to_envelope_v2};
use crate::storage::audit_store::SqliteAuditStore;
use crate::storage::meta::Environment;
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use sqlx::{Column, Executor, Row, TypeInfo};
use std::cmp::Ordering as CmpOrdering;
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{State, WebviewWindow};
use uuid::Uuid;

const DEFAULT_MAX_COMPARE_ROWS: usize = 50_000;
const DEFAULT_SAMPLE_LIMIT: usize = 100;

// ============================================================================
// 1. Cross-Table / Cross-Connection Data Diff & Sync DTOs
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMapping {
    pub source_column: String,
    pub target_column: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DataDiffRowKind {
    Insert,
    Update,
    Delete,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataDiffSampleRow {
    pub kind: DataDiffRowKind,
    pub key_display: String,
    pub changed_columns: Vec<String>,
    pub source_values: Option<Vec<ValueEnvelopeV2>>,
    pub target_values: Option<Vec<ValueEnvelopeV2>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataDiffPreviewRequest {
    pub source_conn_id: String,
    pub source_generation: u64,
    pub source_table: QualifiedName,
    pub target_conn_id: String,
    pub target_generation: u64,
    pub target_table: QualifiedName,
    pub owner_id: String,
    /// Optional explicit key columns (target column names). Defaults to target table primary key.
    #[serde(default)]
    pub key_columns: Vec<String>,
    /// Optional explicit column mapping. Defaults to case-insensitive intersection of source & target columns.
    #[serde(default)]
    pub column_mappings: Vec<ColumnMapping>,
    #[serde(default)]
    pub max_rows: Option<usize>,
    #[serde(default)]
    pub sample_limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataDiffPreviewResponse {
    pub revision: String,
    pub source_engine: EngineKind,
    pub target_engine: EngineKind,
    pub key_columns: Vec<String>,
    pub mapped_columns: Vec<ColumnMapping>,
    pub source_row_count: usize,
    pub target_row_count: usize,
    pub insert_count: usize,
    pub update_count: usize,
    pub delete_count: usize,
    pub unchanged_count: usize,
    pub truncated: bool,
    pub samples: Vec<DataDiffSampleRow>,
    pub target_requires_write_capability: bool,
    pub source_is_prod: bool,
    pub target_is_prod: bool,
    pub cross_env_masking_recommended: bool,
    pub confirmation_target: String,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DataSyncMode {
    /// Insert missing rows from source into target (never updates or deletes existing target rows).
    MigrateAppend,
    /// Insert missing rows and update modified rows (never deletes target-only rows).
    UpsertSync,
    /// Insert missing, update modified, AND delete target-only rows (destructive).
    FullMirror,
}

fn default_mask_mode() -> ExportMaskMode {
    ExportMaskMode::Masked
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataSyncExecuteRequest {
    pub revision: String,
    #[serde(default)]
    pub task_id: Option<String>,
    pub source_conn_id: String,
    pub source_generation: u64,
    pub source_table: QualifiedName,
    pub target_conn_id: String,
    pub target_generation: u64,
    pub target_table: QualifiedName,
    pub owner_id: String,
    pub mode: DataSyncMode,
    #[serde(default)]
    pub key_columns: Vec<String>,
    #[serde(default)]
    pub column_mappings: Vec<ColumnMapping>,
    #[serde(default)]
    pub truncate_target_first: bool,
    #[serde(default = "default_mask_mode")]
    pub mask_mode: ExportMaskMode,
    #[serde(default)]
    pub source_write_capability: Option<String>,
    #[serde(default)]
    pub target_write_capability: Option<String>,
    #[serde(default)]
    pub confirmed_target_name: Option<String>,
    #[serde(default)]
    pub max_rows: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataSyncExecuteResponse {
    pub task_id: String,
    pub mode: DataSyncMode,
    pub inserted: usize,
    pub updated: usize,
    pub deleted: usize,
    pub skipped: usize,
    pub cancelled: bool,
    pub mask_mode: ExportMaskMode,
    pub audit_id: String,
    pub message: String,
}

// ============================================================================
// 2. Internal Table Read & Lossless Value Comparison Helpers
// ============================================================================

struct LoadedTableRows {
    columns: Vec<ColumnMeta>,
    rows: Vec<Vec<ValueEnvelopeV2>>,
    truncated: bool,
}

fn qualified_table_sql(engine: EngineKind, table: &QualifiedName) -> Result<String, ApiError> {
    match &table.schema {
        Some(sch) if !sch.trim().is_empty() && engine != EngineKind::Sqlite => Ok(format!(
            "{}.{}",
            quote_ident_for_engine(engine, sch)?,
            quote_ident_for_engine(engine, &table.name)?
        )),
        _ => quote_ident_for_engine(engine, &table.name),
    }
}

fn envelope_key_token(v: &ValueEnvelopeV2) -> String {
    match v {
        ValueEnvelopeV2::Null { .. } => "N:".into(),
        ValueEnvelopeV2::Int64 { text, .. } => format!("I:{text}"),
        ValueEnvelopeV2::UInt64 { text } => format!("U:{text}"),
        ValueEnvelopeV2::Decimal { text, .. } => format!("D:{}", normalize_decimal_key(text)),
        ValueEnvelopeV2::Float64 { text, .. } => format!("F:{text}"),
        ValueEnvelopeV2::Text { text } => format!("T:{}:{}", text.len(), text),
        ValueEnvelopeV2::Uuid { text } => format!("G:{}", text.to_ascii_lowercase()),
        ValueEnvelopeV2::Timestamp { text, .. } => format!("S:{text}"),
        ValueEnvelopeV2::Json { text, .. } => format!("J:{}:{}", text.len(), text),
        ValueEnvelopeV2::Blob {
            byte_len,
            preview_hex,
            ..
        } => format!("B:{byte_len}:{preview_hex}"),
    }
}

fn normalize_decimal_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(bd) = trimmed.parse::<bigdecimal::BigDecimal>() {
        bd.normalized().to_plain_string()
    } else {
        trimmed.to_string()
    }
}

fn envelope_display_short(v: &ValueEnvelopeV2) -> String {
    match v {
        ValueEnvelopeV2::Null { .. } => "NULL".into(),
        ValueEnvelopeV2::Int64 { text, .. }
        | ValueEnvelopeV2::UInt64 { text }
        | ValueEnvelopeV2::Decimal { text, .. }
        | ValueEnvelopeV2::Float64 { text, .. }
        | ValueEnvelopeV2::Text { text }
        | ValueEnvelopeV2::Uuid { text }
        | ValueEnvelopeV2::Timestamp { text, .. }
        | ValueEnvelopeV2::Json { text, .. } => text.clone(),
        ValueEnvelopeV2::Blob { preview_hex, .. } => format!("0x{preview_hex}"),
    }
}

fn envelopes_losslessly_equal(a: &ValueEnvelopeV2, b: &ValueEnvelopeV2) -> bool {
    match (a, b) {
        (ValueEnvelopeV2::Null { .. }, ValueEnvelopeV2::Null { .. }) => true,
        (ValueEnvelopeV2::Null { .. }, _) | (_, ValueEnvelopeV2::Null { .. }) => false,
        (
            ValueEnvelopeV2::Blob {
                byte_len: al,
                preview_hex: ah,
                truncated: at,
            },
            ValueEnvelopeV2::Blob {
                byte_len: bl,
                preview_hex: bh,
                truncated: bt,
            },
        ) => al == bl && ah == bh && at == bt,
        _ => match compare_envelopes_v2(a, b) {
            Ok(CmpOrdering::Equal) => true,
            Ok(_) => false,
            Err(_) => envelope_key_token(a) == envelope_key_token(b),
        },
    }
}

fn ensure_lossless_sync_cell(v: &ValueEnvelopeV2) -> Result<(), ApiError> {
    if let ValueEnvelopeV2::Blob {
        byte_len,
        preview_hex,
        truncated,
    } = v
    {
        if *truncated || (preview_hex.len() / 2) as u64 != *byte_len {
            return Err(ApiError::new(
                ErrorCode::PrecisionLoss,
                format!(
                    "refusing to sync truncated BLOB ({} of {} bytes present)",
                    preview_hex.len() / 2,
                    byte_len
                ),
            ));
        }
    }
    Ok(())
}

async fn load_table_rows(
    driver: &EngineDriver,
    lease: &ConnectionLease,
    table: &QualifiedName,
    selected_columns: &[String],
    max_rows: usize,
    cancel_flag: Option<&AtomicBool>,
) -> Result<LoadedTableRows, ApiError> {
    let engine = driver.as_driver().kind();
    let q_tbl = qualified_table_sql(engine, table)?;
    let col_list = selected_columns
        .iter()
        .map(|c| quote_ident_for_engine(engine, c))
        .collect::<Result<Vec<_>, _>>()?
        .join(", ");
    let select_sql = format!("SELECT {col_list} FROM {q_tbl}");
    let limit_plus_one = max_rows.saturating_add(1);

    match driver {
        EngineDriver::Sqlite(_) => {
            let db_path = driver.sqlite_db_path(lease).map_err(ApiError::from)?;
            let cols_owned = selected_columns.to_vec();
            let cancel_copy = cancel_flag
                .map(|f| f.load(Ordering::SeqCst))
                .unwrap_or(false);
            if cancel_copy {
                return Ok(LoadedTableRows {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    truncated: false,
                });
            }
            tokio::task::spawn_blocking(move || {
                load_sqlite_rows_blocking(&db_path, &select_sql, &cols_owned, limit_plus_one)
            })
            .await
            .map_err(|e| ApiError::new(ErrorCode::Internal, format!("sync read panicked: {e}")))?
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
            let mut stream = sqlx::query(&select_sql).fetch(&mut *conn);
            let mut columns: Vec<ColumnMeta> = Vec::new();
            let mut rows = Vec::new();
            let mut truncated = false;
            while let Some(row) = stream
                .try_next()
                .await
                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?
            {
                if cancel_flag
                    .map(|f| f.load(Ordering::SeqCst))
                    .unwrap_or(false)
                {
                    break;
                }
                if rows.len() >= max_rows {
                    truncated = true;
                    break;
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
                }
                let mut cells = Vec::with_capacity(columns.len());
                for idx in 0..columns.len() {
                    cells.push(
                        crate::drivers::postgres::pg_row_value_to_envelope_v2(&row, idx)
                            .map_err(ApiError::from)?,
                    );
                }
                rows.push(cells);
            }
            if columns.is_empty() {
                columns = selected_columns
                    .iter()
                    .map(|name| ColumnMeta {
                        name: name.clone(),
                        data_type: "TEXT".into(),
                        nullable: true,
                        is_primary_key: false,
                    })
                    .collect();
            }
            Ok(LoadedTableRows {
                columns,
                rows,
                truncated,
            })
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
            let mut stream = sqlx::query(&select_sql).fetch(&mut *conn);
            let mut columns: Vec<ColumnMeta> = Vec::new();
            let mut rows = Vec::new();
            let mut truncated = false;
            while let Some(row) = stream
                .try_next()
                .await
                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?
            {
                if cancel_flag
                    .map(|f| f.load(Ordering::SeqCst))
                    .unwrap_or(false)
                {
                    break;
                }
                if rows.len() >= max_rows {
                    truncated = true;
                    break;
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
                }
                let mut cells = Vec::with_capacity(columns.len());
                for idx in 0..columns.len() {
                    cells.push(
                        crate::drivers::mysql::mysql_row_value_to_envelope_v2(&row, idx)
                            .map_err(ApiError::from)?,
                    );
                }
                rows.push(cells);
            }
            if columns.is_empty() {
                columns = selected_columns
                    .iter()
                    .map(|name| ColumnMeta {
                        name: name.clone(),
                        data_type: "TEXT".into(),
                        nullable: true,
                        is_primary_key: false,
                    })
                    .collect();
            }
            Ok(LoadedTableRows {
                columns,
                rows,
                truncated,
            })
        }
    }
}

fn load_sqlite_rows_blocking(
    db_path: &Path,
    select_sql: &str,
    selected_columns: &[String],
    limit_plus_one: usize,
) -> Result<LoadedTableRows, ApiError> {
    let conn = open_readonly_worker_conn(db_path)
        .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
    let decl_by_col =
        crate::drivers::sqlite::collect_sqlite_declared_types_for_sql(&conn, select_sql);
    let mut stmt = conn
        .prepare(select_sql)
        .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
    let col_count = stmt.column_count();
    let columns: Vec<ColumnMeta> = (0..col_count)
        .map(|idx| {
            let name = stmt
                .column_name(idx)
                .map(str::to_string)
                .unwrap_or_else(|_| {
                    selected_columns
                        .get(idx)
                        .cloned()
                        .unwrap_or_else(|| format!("col_{idx}"))
                });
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

    let mut rows_iter = stmt
        .query([])
        .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
    let mut rows = Vec::new();
    let mut truncated = false;
    let max_rows = limit_plus_one.saturating_sub(1);
    while let Some(row) = rows_iter
        .next()
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?
    {
        if rows.len() >= max_rows {
            truncated = true;
            break;
        }
        let mut cells = Vec::with_capacity(col_decls.len());
        for (idx, decl) in col_decls.iter().enumerate() {
            let vr = row
                .get_ref(idx)
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            cells.push(value_ref_to_envelope_v2(vr, decl.as_deref()));
        }
        rows.push(cells);
    }
    Ok(LoadedTableRows {
        columns,
        rows,
        truncated,
    })
}

async fn resolve_table_meta(
    driver: &EngineDriver,
    lease: &ConnectionLease,
    table: &QualifiedName,
) -> Result<crate::drivers::TableMeta, ApiError> {
    let snap = driver
        .as_driver()
        .schema_snapshot(lease.clone())
        .await
        .map_err(ApiError::from)?;
    snap.tables
        .into_iter()
        .find(|t| {
            t.name.eq_ignore_ascii_case(&table.name)
                && match (&table.schema, &t.schema) {
                    (Some(req_s), Some(ts)) if !req_s.trim().is_empty() => {
                        req_s.eq_ignore_ascii_case(ts)
                    }
                    _ => true,
                }
        })
        .ok_or_else(|| {
            ApiError::new(
                ErrorCode::InvalidRequest,
                format!(
                    "table '{}' not found in connection '{}'",
                    table.name, lease.conn_id
                ),
            )
        })
}

type ResolvedMapping = (Vec<ColumnMapping>, Vec<String>, Vec<usize>);

fn resolve_mappings_and_keys(
    source_meta: &crate::drivers::TableMeta,
    target_meta: &crate::drivers::TableMeta,
    requested_mappings: &[ColumnMapping],
    requested_keys: &[String],
) -> Result<ResolvedMapping, ApiError> {
    let src_by_lower: HashMap<String, &ColumnMeta> = source_meta
        .columns
        .iter()
        .map(|c| (c.name.to_ascii_lowercase(), c))
        .collect();
    let dst_by_lower: HashMap<String, &ColumnMeta> = target_meta
        .columns
        .iter()
        .map(|c| (c.name.to_ascii_lowercase(), c))
        .collect();

    let mappings: Vec<ColumnMapping> = if requested_mappings.is_empty() {
        let mut auto = Vec::new();
        for sc in &source_meta.columns {
            if let Some(dc) = dst_by_lower.get(&sc.name.to_ascii_lowercase()) {
                auto.push(ColumnMapping {
                    source_column: sc.name.clone(),
                    target_column: dc.name.clone(),
                });
            }
        }
        auto
    } else {
        let mut validated = Vec::with_capacity(requested_mappings.len());
        for m in requested_mappings {
            let sc = src_by_lower
                .get(&m.source_column.trim().to_ascii_lowercase())
                .ok_or_else(|| {
                    ApiError::new(
                        ErrorCode::InvalidRequest,
                        format!(
                            "source column '{}' does not exist in '{}'",
                            m.source_column, source_meta.name
                        ),
                    )
                })?;
            let dc = dst_by_lower
                .get(&m.target_column.trim().to_ascii_lowercase())
                .ok_or_else(|| {
                    ApiError::new(
                        ErrorCode::InvalidRequest,
                        format!(
                            "target column '{}' does not exist in '{}'",
                            m.target_column, target_meta.name
                        ),
                    )
                })?;
            validated.push(ColumnMapping {
                source_column: sc.name.clone(),
                target_column: dc.name.clone(),
            });
        }
        validated
    };

    if mappings.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "no matching columns found between source and target tables; specify columnMappings explicitly",
        ));
    }

    let raw_keys: Vec<String> = if requested_keys.is_empty() {
        target_meta
            .columns
            .iter()
            .filter(|c| c.is_primary_key)
            .map(|c| c.name.clone())
            .collect()
    } else {
        requested_keys
            .iter()
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty())
            .collect()
    };

    if raw_keys.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "target table has no primary key; specify keyColumns explicitly for Data Diff/Sync",
        ));
    }

    let mut key_columns = Vec::with_capacity(raw_keys.len());
    let mut key_indices = Vec::with_capacity(raw_keys.len());
    for rk in &raw_keys {
        let pos = mappings
            .iter()
            .position(|m| m.target_column.eq_ignore_ascii_case(rk))
            .ok_or_else(|| {
                ApiError::new(
                    ErrorCode::InvalidRequest,
                    format!("key column '{rk}' must be included in mapped columns"),
                )
            })?;
        key_columns.push(mappings[pos].target_column.clone());
        key_indices.push(pos);
    }

    Ok((mappings, key_columns, key_indices))
}

type RowUpdate = (
    String,
    Vec<String>,
    Vec<ValueEnvelopeV2>,
    Vec<ValueEnvelopeV2>,
);

struct ComputedDiffPlan {
    revision: String,
    mappings: Vec<ColumnMapping>,
    key_columns: Vec<String>,
    key_indices: Vec<usize>,
    source_cols: Vec<ColumnMeta>,
    target_cols: Vec<ColumnMeta>,
    source_row_count: usize,
    target_row_count: usize,
    inserts: Vec<(String, Vec<ValueEnvelopeV2>)>,
    updates: Vec<RowUpdate>,
    deletes: Vec<(String, Vec<ValueEnvelopeV2>)>,
    unchanged_rows: Vec<Vec<ValueEnvelopeV2>>,
    truncated: bool,
    warnings: Vec<String>,
}

fn build_row_key(
    row: &[ValueEnvelopeV2],
    key_indices: &[usize],
    key_columns: &[String],
) -> (String, String) {
    let mut canonical = String::new();
    let mut display_parts = Vec::with_capacity(key_indices.len());
    for (idx, &col_i) in key_indices.iter().enumerate() {
        if idx > 0 {
            canonical.push('|');
        }
        canonical.push_str(&envelope_key_token(&row[col_i]));
        display_parts.push(format!(
            "{}={}",
            key_columns[idx],
            envelope_display_short(&row[col_i])
        ));
    }
    (canonical, display_parts.join(", "))
}

#[allow(clippy::too_many_arguments)]
async fn compute_diff_plan(
    source_driver: &EngineDriver,
    source_lease: &ConnectionLease,
    source_table: &QualifiedName,
    target_driver: &EngineDriver,
    target_lease: &ConnectionLease,
    target_table: &QualifiedName,
    requested_mappings: &[ColumnMapping],
    requested_keys: &[String],
    max_rows: usize,
    cancel_flag: Option<&AtomicBool>,
) -> Result<ComputedDiffPlan, ApiError> {
    let src_meta = resolve_table_meta(source_driver, source_lease, source_table).await?;
    let dst_meta = resolve_table_meta(target_driver, target_lease, target_table).await?;

    let (mappings, key_columns, key_indices) =
        resolve_mappings_and_keys(&src_meta, &dst_meta, requested_mappings, requested_keys)?;

    let src_col_names: Vec<String> = mappings.iter().map(|m| m.source_column.clone()).collect();
    let dst_col_names: Vec<String> = mappings.iter().map(|m| m.target_column.clone()).collect();

    let src_loaded = load_table_rows(
        source_driver,
        source_lease,
        source_table,
        &src_col_names,
        max_rows,
        cancel_flag,
    )
    .await?;
    let dst_loaded = load_table_rows(
        target_driver,
        target_lease,
        target_table,
        &dst_col_names,
        max_rows,
        cancel_flag,
    )
    .await?;

    let mut warnings = Vec::new();
    let truncated = src_loaded.truncated || dst_loaded.truncated;
    if truncated {
        warnings.push(format!(
            "单次比对上限为 {max_rows} 行，当前结果已截断，仅供预览，无法执行同步。"
        ));
    }

    if src_loaded.rows.iter().chain(&dst_loaded.rows).any(|row| {
        key_indices.iter().any(|&i| {
            matches!(
                row[i],
                ValueEnvelopeV2::Null { .. }
                    | ValueEnvelopeV2::Blob {
                        truncated: true,
                        ..
                    }
            )
        })
    }) {
        return Err(ApiError::new(
            ErrorCode::Conflict,
            "比对键含 NULL 或不完整数据，请选择完整唯一键",
        ));
    }
    let mut src_map: BTreeMap<String, (String, Vec<ValueEnvelopeV2>)> = BTreeMap::new();
    let mut dup_src = 0usize;
    for row in &src_loaded.rows {
        let (k, disp) = build_row_key(row, &key_indices, &key_columns);
        if src_map.insert(k, (disp, row.clone())).is_some() {
            dup_src += 1;
        }
    }
    let mut dst_map: BTreeMap<String, (String, Vec<ValueEnvelopeV2>)> = BTreeMap::new();
    let mut dup_dst = 0usize;
    for row in &dst_loaded.rows {
        let (k, disp) = build_row_key(row, &key_indices, &key_columns);
        if dst_map.insert(k, (disp, row.clone())).is_some() {
            dup_dst += 1;
        }
    }
    if dup_src > 0 || dup_dst > 0 {
        return Err(ApiError::new(
            ErrorCode::Conflict,
            format!(
                "检测到重复比对键（源表 {dup_src} 条、目标表 {dup_dst} 条），建议选择唯一主键列。"
            ),
        ));
    }

    // Bind the preview to both leases, mappings and all mapped values, in key order.
    // Feed one row at a time so we do not materialize a second serialized dataset.
    let mut digest = ring::digest::Context::new(&ring::digest::SHA256);
    let encode_error = |e: serde_json::Error| ApiError::new(ErrorCode::Internal, e.to_string());
    digest.update(
        &serde_json::to_vec(&(
            source_lease,
            source_table,
            target_lease,
            target_table,
            &mappings,
            &key_columns,
            &src_loaded.columns,
            &dst_loaded.columns,
            truncated,
        ))
        .map_err(encode_error)?,
    );
    for rows in [&src_map, &dst_map] {
        digest.update(&(rows.len() as u64).to_be_bytes());
        for (_, row) in rows.values() {
            digest.update(&serde_json::to_vec(row).map_err(encode_error)?);
        }
    }
    use std::fmt::Write;
    let mut revision = String::with_capacity(64);
    for byte in digest.finish().as_ref() {
        write!(&mut revision, "{byte:02x}").expect("String write");
    }

    let mut inserts = Vec::new();
    let mut updates = Vec::new();
    let mut deletes = Vec::new();
    let mut unchanged_rows = Vec::new();

    for (k, (disp, s_row)) in &src_map {
        match dst_map.get(k) {
            None => inserts.push((disp.clone(), s_row.clone())),
            Some((_, d_row)) => {
                let mut changed = Vec::new();
                for (col_idx, m) in mappings.iter().enumerate() {
                    if !envelopes_losslessly_equal(&s_row[col_idx], &d_row[col_idx]) {
                        changed.push(m.target_column.clone());
                    }
                }
                if changed.is_empty() {
                    unchanged_rows.push(s_row.clone());
                } else {
                    updates.push((disp.clone(), changed, s_row.clone(), d_row.clone()));
                }
            }
        }
    }
    for (k, (disp, d_row)) in &dst_map {
        if !src_map.contains_key(k) {
            deletes.push((disp.clone(), d_row.clone()));
        }
    }

    Ok(ComputedDiffPlan {
        revision,
        mappings,
        key_columns,
        key_indices,
        source_cols: src_loaded.columns,
        target_cols: dst_loaded.columns,
        source_row_count: src_loaded.rows.len(),
        target_row_count: dst_loaded.rows.len(),
        inserts,
        updates,
        deletes,
        unchanged_rows,
        truncated,
        warnings,
    })
}

// ============================================================================
// 3. Public Core Functions (`*_with_stores` for Integration Tests & IPC)
// ============================================================================

pub async fn preview_data_diff_with_stores(
    registry: &ConnectionRegistry,
    masking: &DefaultMaskingPolicy,
    request: DataDiffPreviewRequest,
) -> Result<DataDiffPreviewResponse, ApiError> {
    let src_lease = ConnectionLease {
        conn_id: request.source_conn_id.clone(),
        generation: ConnectionGeneration(request.source_generation),
    };
    let dst_lease = ConnectionLease {
        conn_id: request.target_conn_id.clone(),
        generation: ConnectionGeneration(request.target_generation),
    };
    let src_cfg = registry.get_config(&src_lease.conn_id)?;
    let dst_cfg = registry.get_config(&dst_lease.conn_id)?;
    let src_env = registry.get_environment(&src_lease.conn_id)?;
    let dst_env = registry.get_environment(&dst_lease.conn_id)?;
    let src_driver = registry.driver_for_lease(&src_lease)?;
    let dst_driver = registry.driver_for_lease(&dst_lease)?;

    let max_rows = request
        .max_rows
        .unwrap_or(DEFAULT_MAX_COMPARE_ROWS)
        .clamp(1, DEFAULT_MAX_COMPARE_ROWS);
    let sample_limit = request
        .sample_limit
        .unwrap_or(DEFAULT_SAMPLE_LIMIT)
        .clamp(1, 500);

    let plan = compute_diff_plan(
        src_driver.as_ref(),
        &src_lease,
        &request.source_table,
        dst_driver.as_ref(),
        &dst_lease,
        &request.target_table,
        &request.column_mappings,
        &request.key_columns,
        max_rows,
        None,
    )
    .await?;

    let src_mask_ctx = MaskingContext {
        conn_id: request.source_conn_id.clone(),
        table_name: Some(request.source_table.name.clone()),
        row_key: None,
        owner_id: request.owner_id.clone(),
        action: MaskAction::Grid,
        reveal_token: None,
        export_unmasked_authorized: false,
    };
    let dst_mask_ctx = MaskingContext {
        conn_id: request.target_conn_id.clone(),
        table_name: Some(request.target_table.name.clone()),
        row_key: None,
        owner_id: request.owner_id.clone(),
        action: MaskAction::Grid,
        reveal_token: None,
        export_unmasked_authorized: false,
    };

    let mask_row = |ctx: &MaskingContext,
                    cols: &[ColumnMeta],
                    cells: &[ValueEnvelopeV2]|
     -> Result<Vec<ValueEnvelopeV2>, ApiError> {
        let masked = masking
            .apply(
                ctx,
                OwnedRow {
                    columns: cols.to_vec(),
                    cells: cells.to_vec(),
                },
            )
            .map_err(ApiError::from)?;
        if plan
            .key_indices
            .iter()
            .any(|&i| masked.cells[i] != cells[i])
        {
            return Err(ApiError::new(
                ErrorCode::Conflict,
                "脱敏会改变同步键，请改用不含敏感信息的唯一键",
            ));
        }
        Ok(masked.cells)
    };

    let mut samples = Vec::new();
    for (disp, s_row) in plan.inserts.iter() {
        if samples.len() >= sample_limit {
            break;
        }
        samples.push(DataDiffSampleRow {
            kind: DataDiffRowKind::Insert,
            key_display: disp.clone(),
            changed_columns: plan
                .mappings
                .iter()
                .map(|m| m.target_column.clone())
                .collect(),
            source_values: Some(mask_row(&src_mask_ctx, &plan.source_cols, s_row)?),
            target_values: None,
        });
    }
    for (disp, changed, s_row, d_row) in plan.updates.iter() {
        if samples.len() >= sample_limit {
            break;
        }
        samples.push(DataDiffSampleRow {
            kind: DataDiffRowKind::Update,
            key_display: disp.clone(),
            changed_columns: changed.clone(),
            source_values: Some(mask_row(&src_mask_ctx, &plan.source_cols, s_row)?),
            target_values: Some(mask_row(&dst_mask_ctx, &plan.target_cols, d_row)?),
        });
    }
    for (disp, d_row) in plan.deletes.iter() {
        if samples.len() >= sample_limit {
            break;
        }
        samples.push(DataDiffSampleRow {
            kind: DataDiffRowKind::Delete,
            key_display: disp.clone(),
            changed_columns: Vec::new(),
            source_values: None,
            target_values: Some(mask_row(&dst_mask_ctx, &plan.target_cols, d_row)?),
        });
    }

    let source_is_prod = src_env == Environment::Prod;
    let target_is_prod = dst_env == Environment::Prod;

    Ok(DataDiffPreviewResponse {
        revision: plan.revision,
        source_engine: src_cfg.engine,
        target_engine: dst_cfg.engine,
        key_columns: plan.key_columns,
        mapped_columns: plan.mappings,
        source_row_count: plan.source_row_count,
        target_row_count: plan.target_row_count,
        insert_count: plan.inserts.len(),
        update_count: plan.updates.len(),
        delete_count: plan.deletes.len(),
        unchanged_count: plan.unchanged_rows.len(),
        truncated: plan.truncated,
        samples,
        target_requires_write_capability: dst_cfg.read_only || target_is_prod,
        source_is_prod,
        target_is_prod,
        cross_env_masking_recommended: source_is_prod && !target_is_prod,
        confirmation_target: request.target_table.name,
        warnings: plan.warnings,
    })
}

fn bind_envelope_to_rusqlite(val: &ValueEnvelopeV2) -> Result<rusqlite::types::Value, ApiError> {
    ensure_lossless_sync_cell(val)?;
    Ok(match val {
        ValueEnvelopeV2::Null { .. } => rusqlite::types::Value::Null,
        ValueEnvelopeV2::Int64 { text, .. } => {
            if let Ok(i) = text.parse::<i64>() {
                rusqlite::types::Value::Integer(i)
            } else {
                rusqlite::types::Value::Text(text.clone())
            }
        }
        ValueEnvelopeV2::UInt64 { text } => {
            if let Ok(i) = text.parse::<i64>() {
                rusqlite::types::Value::Integer(i)
            } else {
                rusqlite::types::Value::Text(text.clone())
            }
        }
        ValueEnvelopeV2::Decimal { text, .. }
        | ValueEnvelopeV2::Text { text }
        | ValueEnvelopeV2::Uuid { text }
        | ValueEnvelopeV2::Timestamp { text, .. }
        | ValueEnvelopeV2::Json { text, .. } => rusqlite::types::Value::Text(text.clone()),
        ValueEnvelopeV2::Float64 { text, .. } => {
            if let Ok(f) = text.parse::<f64>() {
                rusqlite::types::Value::Real(f)
            } else {
                rusqlite::types::Value::Text(text.clone())
            }
        }
        ValueEnvelopeV2::Blob { preview_hex, .. } => {
            let bytes = decode_hex_bytes(preview_hex)?;
            rusqlite::types::Value::Blob(bytes)
        }
    })
}

fn decode_hex_bytes(hex: &str) -> Result<Vec<u8>, ApiError> {
    if hex.len() % 2 != 0 {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "invalid hex length in BLOB envelope",
        ));
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    for chunk in hex.as_bytes().chunks_exact(2) {
        let s = std::str::from_utf8(chunk)
            .map_err(|_| ApiError::new(ErrorCode::InvalidRequest, "invalid hex bytes"))?;
        let b = u8::from_str_radix(s, 16)
            .map_err(|_| ApiError::new(ErrorCode::InvalidRequest, "invalid hex digit"))?;
        out.push(b);
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
pub async fn execute_data_sync_with_stores(
    window_label: &str,
    registry: &ConnectionRegistry,
    capabilities: &dyn CapabilityStore,
    masking: &DefaultMaskingPolicy,
    audit_sink: &dyn AuditSink,
    transfers: &TransferTaskRegistry,
    request: DataSyncExecuteRequest,
) -> Result<DataSyncExecuteResponse, ApiError> {
    let src_lease = ConnectionLease {
        conn_id: request.source_conn_id.clone(),
        generation: ConnectionGeneration(request.source_generation),
    };
    let dst_lease = ConnectionLease {
        conn_id: request.target_conn_id.clone(),
        generation: ConnectionGeneration(request.target_generation),
    };
    let dst_cfg = registry.get_config(&dst_lease.conn_id)?;
    let src_env = registry.get_environment(&src_lease.conn_id)?;
    let dst_env = registry.get_environment(&dst_lease.conn_id)?;
    let src_driver = registry.driver_for_lease(&src_lease)?;
    let dst_driver = registry.driver_for_lease(&dst_lease)?;

    // 1. Enforce target PROD / read-only WriteCapability BEFORE touching DB
    if dst_cfg.read_only || dst_env == Environment::Prod {
        let token = request.target_write_capability.as_deref().ok_or_else(|| {
            ApiError::new(
                ErrorCode::Forbidden,
                "syncing data into a read-only/PROD target requires an active target WriteCapability",
            )
        })?;
        capabilities
            .verify_token(
                token,
                &dst_lease,
                &request.owner_id,
                window_label,
                CapabilityScope {
                    import: true,
                    sql_write: true,
                    ..Default::default()
                },
            )
            .map_err(ApiError::from)?;
    }

    // 2. Enforce source export_unmasked capability when requesting unmasked copy from a PROD source
    let apply_masking = match request.mask_mode {
        ExportMaskMode::Masked => true,
        ExportMaskMode::UnmaskedAuthorized => {
            if src_env == Environment::Prod {
                let token = request.source_write_capability.as_deref().ok_or_else(|| {
                    ApiError::new(
                        ErrorCode::PiiRevealDenied,
                        "unmasked data sync from a PROD source requires a source WriteCapability with export_unmasked scope",
                    )
                })?;
                capabilities
                    .verify_token(
                        token,
                        &src_lease,
                        &request.owner_id,
                        window_label,
                        CapabilityScope {
                            export_unmasked: true,
                            ..Default::default()
                        },
                    )
                    .map_err(ApiError::from)?;
            }
            false
        }
    };

    let registration = transfers.start(
        request.task_id.as_deref(),
        "data_sync",
        &request.target_conn_id,
    )?;
    let task_id = registration.id.clone();
    let cancel_flag = registration.flag.clone();
    let max_rows = request
        .max_rows
        .unwrap_or(DEFAULT_MAX_COMPARE_ROWS)
        .clamp(1, DEFAULT_MAX_COMPARE_ROWS);

    let plan = compute_diff_plan(
        src_driver.as_ref(),
        &src_lease,
        &request.source_table,
        dst_driver.as_ref(),
        &dst_lease,
        &request.target_table,
        &request.column_mappings,
        &request.key_columns,
        max_rows,
        Some(&cancel_flag),
    )
    .await?;
    if plan.truncated || cancel_flag.load(Ordering::SeqCst) {
        return Err(ApiError::new(
            ErrorCode::Conflict,
            "比对已截断或取消，未写入目标表",
        ));
    }
    if request.revision != plan.revision {
        return Err(ApiError::new(
            ErrorCode::Conflict,
            "源表、目标表或映射已经变化，请重新比对后再执行",
        ));
    }
    registry.driver_for_lease(&src_lease)?;
    registry.driver_for_lease(&dst_lease)?;

    let will_delete = request.truncate_target_first
        || (request.mode == DataSyncMode::FullMirror && !plan.deletes.is_empty());
    if will_delete {
        let confirmed = request
            .confirmed_target_name
            .as_deref()
            .map(str::trim)
            .unwrap_or("");
        if confirmed != request.target_table.name {
            return Err(ApiError::new(
                ErrorCode::SqlWriteBlocked,
                format!(
                    "destructive data sync ({} deletes / truncate={}) requires exact target table name '{}' in confirmedTargetName",
                    plan.deletes.len(),
                    request.truncate_target_first,
                    request.target_table.name
                ),
            ));
        }
    }

    // Apply MaskingPolicy to source rows if Masked mode is active
    let src_mask_ctx = MaskingContext {
        conn_id: request.source_conn_id.clone(),
        table_name: Some(request.source_table.name.clone()),
        row_key: None,
        owner_id: request.owner_id.clone(),
        action: MaskAction::Export,
        reveal_token: None,
        export_unmasked_authorized: !apply_masking,
    };
    let transform_row = |cells: &[ValueEnvelopeV2]| -> Result<Vec<ValueEnvelopeV2>, ApiError> {
        for c in cells {
            ensure_lossless_sync_cell(c)?;
        }
        if !apply_masking {
            return Ok(cells.to_vec());
        }
        let masked = masking
            .apply(
                &src_mask_ctx,
                OwnedRow {
                    columns: plan.source_cols.clone(),
                    cells: cells.to_vec(),
                },
            )
            .map_err(ApiError::from)?;
        if plan
            .key_indices
            .iter()
            .any(|&i| masked.cells[i] != cells[i])
        {
            return Err(ApiError::new(
                ErrorCode::Conflict,
                "脱敏会改变同步键，请改用不含敏感信息的唯一键",
            ));
        }
        Ok(masked.cells)
    };

    let mut rows_to_insert: Vec<Vec<ValueEnvelopeV2>> = Vec::new();
    let mut rows_to_update: Vec<Vec<ValueEnvelopeV2>> = Vec::new();
    let mut keys_to_delete: Vec<Vec<ValueEnvelopeV2>> = Vec::new();

    if request.truncate_target_first {
        for (_, row) in &plan.inserts {
            rows_to_insert.push(transform_row(row)?);
        }
        for (_, _, s_row, _) in &plan.updates {
            rows_to_insert.push(transform_row(s_row)?);
        }
        // Use the same complete source snapshot; never re-read a limited result after planning.
        for row in &plan.unchanged_rows {
            rows_to_insert.push(transform_row(row)?);
        }
    } else {
        for (_, row) in &plan.inserts {
            rows_to_insert.push(transform_row(row)?);
        }
        if matches!(
            request.mode,
            DataSyncMode::UpsertSync | DataSyncMode::FullMirror
        ) {
            for (_, _, s_row, _) in &plan.updates {
                rows_to_update.push(transform_row(s_row)?);
            }
        }
        if request.mode == DataSyncMode::FullMirror {
            for (_, d_row) in &plan.deletes {
                let kvals: Vec<ValueEnvelopeV2> =
                    plan.key_indices.iter().map(|&i| d_row[i].clone()).collect();
                keys_to_delete.push(kvals);
            }
        }
    }

    let skipped = match request.mode {
        _ if request.truncate_target_first => 0,
        DataSyncMode::MigrateAppend if !request.truncate_target_first => {
            plan.updates.len() + plan.unchanged_rows.len()
        }
        _ => plan.unchanged_rows.len(),
    };

    // 3. Record Pending AEAD audit before modifying target DB
    let audit_id = Uuid::new_v4().to_string();
    let intent_bytes = serde_json::to_vec(&serde_json::json!({
        "operation": "data_sync",
        "sourceConnId": request.source_conn_id,
        "sourceTable": request.source_table,
        "targetConnId": request.target_conn_id,
        "targetTable": request.target_table,
        "mode": request.mode,
        "truncateTargetFirst": request.truncate_target_first,
        "maskMode": request.mask_mode,
        "plannedInserts": rows_to_insert.len(),
        "plannedUpdates": rows_to_update.len(),
        "plannedDeletes": keys_to_delete.len(),
    }))
    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let request_hash = hash_audit_field(&String::from_utf8_lossy(&intent_bytes));
    let before_sealed = audit_sink
        .seal_payload(&intent_bytes)
        .map_err(ApiError::from)?;

    audit_sink
        .append(AuditRecordInput {
            audit_id: audit_id.clone(),
            conn_id: request.target_conn_id.clone(),
            generation: request.target_generation,
            owner_id_hash: hash_audit_field(&request.owner_id),
            action: AuditAction::Import,
            request_hash,
            target: Some(request.target_table.clone()),
            before: Some(before_sealed),
            after: None,
            metadata: serde_json::json!({
                "operation": "data_sync",
                "mode": request.mode,
                "sourceConnId": request.source_conn_id,
                "sourceTable": request.source_table.name,
                "maskMode": request.mask_mode,
            }),
            status: AuditStatus::Pending,
        })
        .map_err(ApiError::from)?;
    audit_sink.flush().map_err(ApiError::from)?;

    let target_columns: Vec<String> = plan
        .mappings
        .iter()
        .map(|m| m.target_column.clone())
        .collect();
    let non_key_indices: Vec<usize> = (0..target_columns.len())
        .filter(|i| !plan.key_indices.contains(i))
        .collect();

    let replace_count = request
        .truncate_target_first
        .then_some(plan.target_row_count);
    // 4. Execute inside a single atomic transaction on the target engine
    let exec_res: Result<(usize, usize, usize, bool), ApiError> = match dst_driver.as_ref() {
        EngineDriver::Sqlite(_) => {
            let db_path = dst_driver
                .sqlite_db_path(&dst_lease)
                .map_err(ApiError::from)?;
            let tbl = request.target_table.clone();
            let key_cols = plan.key_columns.clone();
            let key_idx = plan.key_indices.clone();

            let cancel_c = Arc::clone(&cancel_flag);
            tokio::task::spawn_blocking(move || {
                execute_sqlite_data_sync(
                    &db_path,
                    &tbl,
                    &target_columns,
                    &key_cols,
                    &key_idx,
                    &non_key_indices,
                    replace_count,
                    &rows_to_insert,
                    &rows_to_update,
                    &keys_to_delete,
                    &cancel_c,
                )
            })
            .await
            .map_err(|e| ApiError::new(ErrorCode::Internal, format!("sync worker panicked: {e}")))?
        }
        EngineDriver::Postgres(pg) => {
            execute_pg_data_sync(
                pg,
                &dst_lease,
                &request.target_table,
                &target_columns,
                &plan.key_columns,
                &plan.key_indices,
                &non_key_indices,
                replace_count,
                &rows_to_insert,
                &rows_to_update,
                &keys_to_delete,
                &cancel_flag,
            )
            .await
        }
        EngineDriver::Mysql(my) => {
            execute_mysql_data_sync(
                my,
                &dst_lease,
                &request.target_table,
                &target_columns,
                &plan.key_columns,
                &plan.key_indices,
                &non_key_indices,
                replace_count,
                &rows_to_insert,
                &rows_to_update,
                &keys_to_delete,
                &cancel_flag,
            )
            .await
        }
    };

    match exec_res {
        Ok((inserted, updated, deleted, cancelled)) => {
            let after_bytes = serde_json::to_vec(&serde_json::json!({
                "operation": "data_sync",
                "inserted": inserted,
                "updated": updated,
                "deleted": deleted,
                "skipped": skipped,
                "cancelled": cancelled,
            }))
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            write_outcome::finish(
                audit_sink,
                &audit_id,
                dst_lease.generation.0,
                &after_bytes,
                cancelled,
            )?;
            Ok(DataSyncExecuteResponse {
                task_id,
                mode: request.mode,
                inserted,
                updated,
                deleted,
                skipped,
                cancelled,
                mask_mode: request.mask_mode,
                audit_id,
                message: if cancelled {
                    "数据同步已取消并原子回滚".into()
                } else {
                    format!(
                        "已原子同步：新增 {inserted} 行 · 更新 {updated} 行 · 删除 {deleted} 行 · 跳过 {skipped} 行"
                    )
                },
            })
        }
        Err(err) if err.code == ErrorCode::CommitOutcomeUnknown => Err(write_outcome::with_audit(
            err,
            dst_lease.generation.0,
            &[audit_id],
        )),
        Err(err) => {
            let after_bytes = serde_json::to_vec(&serde_json::json!({
                "operation": "data_sync",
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

fn verify_count(actual: u64, expected: usize) -> Result<(), ApiError> {
    if actual != expected as u64 {
        return Err(ApiError::new(
            ErrorCode::Conflict,
            format!("目标表已变化，预计影响 {expected} 行，实际影响 {actual} 行，停止同步"),
        ));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn execute_sqlite_data_sync(
    db_path: &Path,
    table: &QualifiedName,
    target_columns: &[String],
    key_columns: &[String],
    key_indices: &[usize],
    non_key_indices: &[usize],
    replace_count: Option<usize>,
    inserts: &[Vec<ValueEnvelopeV2>],
    updates: &[Vec<ValueEnvelopeV2>],
    deletes: &[Vec<ValueEnvelopeV2>],
    cancel_flag: &AtomicBool,
) -> Result<(usize, usize, usize, bool), ApiError> {
    let q_tbl = qualified_table_sql(EngineKind::Sqlite, table)?;
    let q_cols: Vec<String> = target_columns
        .iter()
        .map(|c| quote_ident_for_engine(EngineKind::Sqlite, c))
        .collect::<Result<Vec<_>, _>>()?;
    let placeholders = (1..=q_cols.len())
        .map(|i| format!("?{i}"))
        .collect::<Vec<_>>()
        .join(", ");
    let insert_sql = format!(
        "INSERT INTO {q_tbl} ({}) VALUES ({placeholders})",
        q_cols.join(", ")
    );

    let where_key = key_columns
        .iter()
        .enumerate()
        .map(|(idx, c)| {
            Ok(format!(
                "{} = ?{}",
                quote_ident_for_engine(EngineKind::Sqlite, c)?,
                idx + 1
            ))
        })
        .collect::<Result<Vec<_>, ApiError>>()?
        .join(" AND ");
    let delete_sql = format!("DELETE FROM {q_tbl} WHERE {where_key}");

    let update_sql = if !non_key_indices.is_empty() {
        let set_parts = non_key_indices
            .iter()
            .enumerate()
            .map(|(i, &col_i)| format!("{} = ?{}", q_cols[col_i], i + 1))
            .collect::<Vec<_>>()
            .join(", ");
        let key_offset = non_key_indices.len();
        let where_parts = key_columns
            .iter()
            .enumerate()
            .map(|(i, c)| {
                Ok(format!(
                    "{} = ?{}",
                    quote_ident_for_engine(EngineKind::Sqlite, c)?,
                    key_offset + i + 1
                ))
            })
            .collect::<Result<Vec<_>, ApiError>>()?
            .join(" AND ");
        Some(format!(
            "UPDATE {q_tbl} SET {set_parts} WHERE {where_parts}"
        ))
    } else {
        None
    };

    let conn = rusqlite::Connection::open(db_path)
        .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
    let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;

    let mut inserted = 0usize;
    let mut updated = 0usize;
    let mut deleted = 0usize;

    let run_tx = (|| -> Result<bool, ApiError> {
        if let Some(expected) = replace_count {
            let n = conn
                .execute(&format!("DELETE FROM {q_tbl}"), [])
                .map_err(|e| {
                    ApiError::new(ErrorCode::InvalidSql, redact_log_message(&e.to_string()))
                })?;
            verify_count(n as u64, expected)?;
            deleted += n;
        }
        {
            let mut stmt = conn
                .prepare(&insert_sql)
                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
            for row in inserts {
                if inserted % 100 == 0 && cancel_flag.load(Ordering::SeqCst) {
                    return Ok(true);
                }
                let params: Vec<rusqlite::types::Value> = row
                    .iter()
                    .map(bind_envelope_to_rusqlite)
                    .collect::<Result<Vec<_>, _>>()?;
                let affected = stmt
                    .execute(rusqlite::params_from_iter(params.iter()))
                    .map_err(|e| {
                        ApiError::new(
                            ErrorCode::ImportConflict,
                            format!(
                                "SQLite insert failed during sync: {}",
                                redact_log_message(&e.to_string())
                            ),
                        )
                    })?;
                verify_count(affected as u64, 1)?;
                inserted += 1;
            }
        }
        if let Some(ref u_sql) = update_sql {
            let mut stmt = conn
                .prepare(u_sql)
                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
            for row in updates {
                if updated % 100 == 0 && cancel_flag.load(Ordering::SeqCst) {
                    return Ok(true);
                }
                let mut params = Vec::with_capacity(non_key_indices.len() + key_indices.len());
                for &i in non_key_indices {
                    params.push(bind_envelope_to_rusqlite(&row[i])?);
                }
                for &i in key_indices {
                    params.push(bind_envelope_to_rusqlite(&row[i])?);
                }
                let affected = stmt
                    .execute(rusqlite::params_from_iter(params.iter()))
                    .map_err(|e| {
                        ApiError::new(
                            ErrorCode::ImportConflict,
                            format!(
                                "SQLite update failed during sync: {}",
                                redact_log_message(&e.to_string())
                            ),
                        )
                    })?;
                verify_count(affected as u64, 1)?;
                updated += 1;
            }
        }
        if !deletes.is_empty() {
            let mut stmt = conn
                .prepare(&delete_sql)
                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
            for key_vals in deletes {
                if deleted % 100 == 0 && cancel_flag.load(Ordering::SeqCst) {
                    return Ok(true);
                }
                let params: Vec<rusqlite::types::Value> = key_vals
                    .iter()
                    .map(bind_envelope_to_rusqlite)
                    .collect::<Result<Vec<_>, _>>()?;
                let affected = stmt
                    .execute(rusqlite::params_from_iter(params.iter()))
                    .map_err(|e| {
                        ApiError::new(
                            ErrorCode::ImportConflict,
                            format!(
                                "SQLite delete failed during sync: {}",
                                redact_log_message(&e.to_string())
                            ),
                        )
                    })?;
                verify_count(affected as u64, 1)?;
                deleted += 1;
            }
        }
        Ok(cancel_flag.load(Ordering::SeqCst))
    })();

    match run_tx {
        Ok(true) => {
            conn.execute_batch("ROLLBACK")
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            Ok((0, 0, 0, true))
        }
        Ok(false) => {
            conn.execute_batch("COMMIT").map_err(|e| {
                let _ = conn.execute_batch("ROLLBACK");
                ApiError::new(
                    ErrorCode::Internal,
                    format!("SQLite sync COMMIT failed: {e}"),
                )
            })?;
            Ok((inserted, updated, deleted, false))
        }
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(err)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_pg_data_sync(
    pg: &crate::drivers::postgres::PostgresDriver,
    lease: &ConnectionLease,
    table: &QualifiedName,
    target_columns: &[String],
    key_columns: &[String],
    key_indices: &[usize],
    non_key_indices: &[usize],
    replace_count: Option<usize>,
    inserts: &[Vec<ValueEnvelopeV2>],
    updates: &[Vec<ValueEnvelopeV2>],
    deletes: &[Vec<ValueEnvelopeV2>],
    cancel_flag: &AtomicBool,
) -> Result<(usize, usize, usize, bool), ApiError> {
    let pool = pg.query_pool(&lease.conn_id).ok_or_else(|| {
        ApiError::new(
            ErrorCode::ConnectionClosed,
            format!("PostgreSQL pool closed for '{}'", lease.conn_id),
        )
    })?;
    let q_tbl = qualified_table_sql(EngineKind::Postgres, table)?;
    let q_cols: Vec<String> = target_columns
        .iter()
        .map(|c| quote_ident_for_engine(EngineKind::Postgres, c))
        .collect::<Result<Vec<_>, _>>()?;

    let mut tx = RemoteTx::begin(&pool)
        .await
        .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;

    let mut inserted = 0usize;
    let mut updated = 0usize;
    let mut deleted = 0usize;

    if let Some(expected) = replace_count {
        let done = tx
            .execute(format!("DELETE FROM {q_tbl}").as_str())
            .await
            .map_err(|e| {
                ApiError::new(ErrorCode::InvalidSql, redact_log_message(&e.to_string()))
            })?;
        verify_count(done.rows_affected(), expected)?;
        deleted += done.rows_affected() as usize;
    }

    for row in inserts {
        if cancel_flag.load(Ordering::SeqCst) {
            tx.rollback()
                .await
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            return Ok((0, 0, 0, true));
        }
        let vals = row
            .iter()
            .map(|c| crate::commands::transfer::envelope_to_sql_literal(EngineKind::Postgres, c))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "INSERT INTO {q_tbl} ({}) VALUES ({vals})",
            q_cols.join(", ")
        );
        let result = tx.execute(sql.as_str()).await.map_err(|e| {
            ApiError::new(
                ErrorCode::ImportConflict,
                format!(
                    "PostgreSQL sync insert failed: {}",
                    redact_log_message(&e.to_string())
                ),
            )
        })?;
        verify_count(result.rows_affected(), 1)?;
        inserted += 1;
    }

    if !non_key_indices.is_empty() {
        for row in updates {
            if cancel_flag.load(Ordering::SeqCst) {
                tx.rollback()
                    .await
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
                return Ok((0, 0, 0, true));
            }
            let set_clause = non_key_indices
                .iter()
                .map(|&i| {
                    format!(
                        "{} = {}",
                        q_cols[i],
                        crate::commands::transfer::envelope_to_sql_literal(
                            EngineKind::Postgres,
                            &row[i]
                        )
                    )
                })
                .collect::<Vec<_>>()
                .join(", ");
            let where_clause = key_columns
                .iter()
                .zip(key_indices.iter())
                .map(|(kc, &ki)| {
                    Ok(format!(
                        "{} = {}",
                        quote_ident_for_engine(EngineKind::Postgres, kc)?,
                        crate::commands::transfer::envelope_to_sql_literal(
                            EngineKind::Postgres,
                            &row[ki]
                        )
                    ))
                })
                .collect::<Result<Vec<_>, ApiError>>()?
                .join(" AND ");
            let sql = format!("UPDATE {q_tbl} SET {set_clause} WHERE {where_clause}");
            let result = tx.execute(sql.as_str()).await.map_err(|e| {
                ApiError::new(
                    ErrorCode::ImportConflict,
                    format!(
                        "PostgreSQL sync update failed: {}",
                        redact_log_message(&e.to_string())
                    ),
                )
            })?;
            verify_count(result.rows_affected(), 1)?;
            updated += 1;
        }
    }

    for key_vals in deletes {
        if cancel_flag.load(Ordering::SeqCst) {
            tx.rollback()
                .await
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            return Ok((0, 0, 0, true));
        }
        let where_clause = key_columns
            .iter()
            .zip(key_vals.iter())
            .map(|(kc, kv)| {
                Ok(format!(
                    "{} = {}",
                    quote_ident_for_engine(EngineKind::Postgres, kc)?,
                    crate::commands::transfer::envelope_to_sql_literal(EngineKind::Postgres, kv)
                ))
            })
            .collect::<Result<Vec<_>, ApiError>>()?
            .join(" AND ");
        let sql = format!("DELETE FROM {q_tbl} WHERE {where_clause}");
        let result = tx.execute(sql.as_str()).await.map_err(|e| {
            ApiError::new(
                ErrorCode::ImportConflict,
                format!(
                    "PostgreSQL sync delete failed: {}",
                    redact_log_message(&e.to_string())
                ),
            )
        })?;
        verify_count(result.rows_affected(), 1)?;
        deleted += 1;
    }

    if cancel_flag.load(Ordering::SeqCst) {
        tx.rollback()
            .await
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
        return Ok((0, 0, 0, true));
    }
    tx.commit().await?;
    Ok((inserted, updated, deleted, false))
}

#[allow(clippy::too_many_arguments)]
async fn execute_mysql_data_sync(
    my: &crate::drivers::mysql::MysqlDriver,
    lease: &ConnectionLease,
    table: &QualifiedName,
    target_columns: &[String],
    key_columns: &[String],
    key_indices: &[usize],
    non_key_indices: &[usize],
    replace_count: Option<usize>,
    inserts: &[Vec<ValueEnvelopeV2>],
    updates: &[Vec<ValueEnvelopeV2>],
    deletes: &[Vec<ValueEnvelopeV2>],
    cancel_flag: &AtomicBool,
) -> Result<(usize, usize, usize, bool), ApiError> {
    let pool = my.query_pool(&lease.conn_id).ok_or_else(|| {
        ApiError::new(
            ErrorCode::ConnectionClosed,
            format!("MySQL pool closed for '{}'", lease.conn_id),
        )
    })?;
    let q_tbl = qualified_table_sql(EngineKind::Mysql, table)?;
    let q_cols: Vec<String> = target_columns
        .iter()
        .map(|c| quote_ident_for_engine(EngineKind::Mysql, c))
        .collect::<Result<Vec<_>, _>>()?;

    let mut tx = RemoteTx::begin(&pool)
        .await
        .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;

    let mut inserted = 0usize;
    let mut updated = 0usize;
    let mut deleted = 0usize;

    if let Some(expected) = replace_count {
        let done = tx
            .execute(format!("DELETE FROM {q_tbl}").as_str())
            .await
            .map_err(|e| {
                ApiError::new(ErrorCode::InvalidSql, redact_log_message(&e.to_string()))
            })?;
        verify_count(done.rows_affected(), expected)?;
        deleted += done.rows_affected() as usize;
    }

    for row in inserts {
        if cancel_flag.load(Ordering::SeqCst) {
            tx.rollback()
                .await
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            return Ok((0, 0, 0, true));
        }
        let vals = row
            .iter()
            .map(|c| crate::commands::transfer::envelope_to_sql_literal(EngineKind::Mysql, c))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "INSERT INTO {q_tbl} ({}) VALUES ({vals})",
            q_cols.join(", ")
        );
        let result = tx.execute(sql.as_str()).await.map_err(|e| {
            ApiError::new(
                ErrorCode::ImportConflict,
                format!(
                    "MySQL sync insert failed: {}",
                    redact_log_message(&e.to_string())
                ),
            )
        })?;
        verify_count(result.rows_affected(), 1)?;
        inserted += 1;
    }

    if !non_key_indices.is_empty() {
        for row in updates {
            if cancel_flag.load(Ordering::SeqCst) {
                tx.rollback()
                    .await
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
                return Ok((0, 0, 0, true));
            }
            let set_clause = non_key_indices
                .iter()
                .map(|&i| {
                    format!(
                        "{} = {}",
                        q_cols[i],
                        crate::commands::transfer::envelope_to_sql_literal(
                            EngineKind::Mysql,
                            &row[i]
                        )
                    )
                })
                .collect::<Vec<_>>()
                .join(", ");
            let where_clause = key_columns
                .iter()
                .zip(key_indices.iter())
                .map(|(kc, &ki)| {
                    Ok(format!(
                        "{} = {}",
                        quote_ident_for_engine(EngineKind::Mysql, kc)?,
                        crate::commands::transfer::envelope_to_sql_literal(
                            EngineKind::Mysql,
                            &row[ki]
                        )
                    ))
                })
                .collect::<Result<Vec<_>, ApiError>>()?
                .join(" AND ");
            let sql = format!("UPDATE {q_tbl} SET {set_clause} WHERE {where_clause}");
            let result = tx.execute(sql.as_str()).await.map_err(|e| {
                ApiError::new(
                    ErrorCode::ImportConflict,
                    format!(
                        "MySQL sync update failed: {}",
                        redact_log_message(&e.to_string())
                    ),
                )
            })?;
            verify_count(result.rows_affected(), 1)?;
            updated += 1;
        }
    }

    for key_vals in deletes {
        if cancel_flag.load(Ordering::SeqCst) {
            tx.rollback()
                .await
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            return Ok((0, 0, 0, true));
        }
        let where_clause = key_columns
            .iter()
            .zip(key_vals.iter())
            .map(|(kc, kv)| {
                Ok(format!(
                    "{} = {}",
                    quote_ident_for_engine(EngineKind::Mysql, kc)?,
                    crate::commands::transfer::envelope_to_sql_literal(EngineKind::Mysql, kv)
                ))
            })
            .collect::<Result<Vec<_>, ApiError>>()?
            .join(" AND ");
        let sql = format!("DELETE FROM {q_tbl} WHERE {where_clause}");
        let result = tx.execute(sql.as_str()).await.map_err(|e| {
            ApiError::new(
                ErrorCode::ImportConflict,
                format!(
                    "MySQL sync delete failed: {}",
                    redact_log_message(&e.to_string())
                ),
            )
        })?;
        verify_count(result.rows_affected(), 1)?;
        deleted += 1;
    }

    if cancel_flag.load(Ordering::SeqCst) {
        tx.rollback()
            .await
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
        return Ok((0, 0, 0, true));
    }
    tx.commit().await?;
    Ok((inserted, updated, deleted, false))
}

// ============================================================================
// 4. Tauri IPC Command Handlers
// ============================================================================

#[tauri::command]
pub async fn data_diff_preview(
    registry: State<'_, Arc<ConnectionRegistry>>,
    masking: State<'_, Arc<DefaultMaskingPolicy>>,
    request: DataDiffPreviewRequest,
) -> Result<DataDiffPreviewResponse, ApiError> {
    preview_data_diff_with_stores(registry.as_ref(), masking.as_ref(), request).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn data_sync_execute(
    window: WebviewWindow,
    registry: State<'_, Arc<ConnectionRegistry>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    masking: State<'_, Arc<DefaultMaskingPolicy>>,
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    transfers: State<'_, Arc<TransferTaskRegistry>>,
    request: DataSyncExecuteRequest,
) -> Result<DataSyncExecuteResponse, ApiError> {
    execute_data_sync_with_stores(
        window.label(),
        registry.as_ref(),
        capabilities.as_ref(),
        masking.as_ref(),
        audit_store.as_ref(),
        transfers.as_ref(),
        request,
    )
    .await
}
