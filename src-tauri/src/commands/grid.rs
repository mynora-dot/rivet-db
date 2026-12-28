use crate::api::protocol_v1::{ApiError, ErrorCode, ValueEnvelopeV2};
use crate::commands::mutation::{quote_ident_for_engine, KeyValue};
use crate::drivers::lease::ConnectionRegistry;
use crate::drivers::mysql::mysql_row_value_to_envelope_v2;
use crate::drivers::postgres::pg_row_value_to_envelope_v2;
use crate::drivers::sqlite::collect_sqlite_declared_types_for_sql;
use crate::drivers::{ColumnMeta, ConnectionGeneration, ConnectionLease, EngineDriver, EngineKind};
use crate::security::masking::{
    DefaultMaskingPolicy, MaskAction, MaskingContext, MaskingPolicy, OwnedRow, PiiClass,
};
use crate::security::sql_guard::{
    DefaultSqlGuard, QualifiedName, SqlDialect, SqlExecutionMode, SqlGuard, SqlGuardRequest,
};
use crate::sqlite::{open_readonly_worker_conn, value_ref_to_envelope_v2};
use rusqlite::types::Value as SqliteValue;
use serde::{Deserialize, Serialize};
use sqlx::{Column, Row, TypeInfo};
use std::sync::Arc;
use std::time::Instant;
use tauri::State;

const MAX_FK_PEEK_LIMIT: usize = 20;
const DEFAULT_BLOB_MAX_BYTES: usize = 1024 * 1024; // 1 MiB
const HARD_BLOB_MAX_BYTES: usize = 4 * 1024 * 1024; // 4 MiB

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FkPeekRequest {
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    #[serde(default)]
    pub target_schema: Option<String>,
    pub target_table: String,
    pub target_column: String,
    pub lookup_value: ValueEnvelopeV2,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FkPeekResponse {
    pub target_table: String,
    pub target_column: String,
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<ValueEnvelopeV2>>,
    pub total_matched: usize,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadBlobRequest {
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub table: QualifiedName,
    pub primary_key: Vec<KeyValue>,
    pub column: String,
    #[serde(default)]
    pub max_bytes: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadBlobResponse {
    pub column: String,
    pub byte_len: usize,
    pub returned_bytes: usize,
    pub truncated: bool,
    pub hex: String,
    pub utf8_preview: Option<String>,
    pub mime_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableCountRequest {
    pub conn_id: String,
    pub generation: u64,
    pub table: QualifiedName,
    #[serde(default)]
    pub where_sql: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableCountResponse {
    pub exact_count: u64,
    pub elapsed_ms: u64,
}

fn qualified_table_sql(engine: EngineKind, table: &QualifiedName) -> Result<String, ApiError> {
    let q_tbl = quote_ident_for_engine(engine, &table.name)?;
    if let Some(schema) = table
        .schema
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if engine == EngineKind::Sqlite && schema.eq_ignore_ascii_case("main") {
            return Ok(q_tbl);
        }
        let q_sch = quote_ident_for_engine(engine, schema)?;
        Ok(format!("{q_sch}.{q_tbl}"))
    } else {
        Ok(q_tbl)
    }
}

fn envelope_to_sqlite_param(val: &ValueEnvelopeV2) -> Result<SqliteValue, ApiError> {
    match val {
        ValueEnvelopeV2::Null { .. } => Ok(SqliteValue::Null),
        ValueEnvelopeV2::Int64 { text, .. } => {
            if let Ok(i) = text.parse::<i64>() {
                Ok(SqliteValue::Integer(i))
            } else {
                Ok(SqliteValue::Text(text.clone()))
            }
        }
        ValueEnvelopeV2::UInt64 { text } => {
            if let Ok(i) = text.parse::<i64>() {
                Ok(SqliteValue::Integer(i))
            } else {
                Ok(SqliteValue::Text(text.clone()))
            }
        }
        ValueEnvelopeV2::Decimal { text, .. }
        | ValueEnvelopeV2::Text { text }
        | ValueEnvelopeV2::Uuid { text }
        | ValueEnvelopeV2::Timestamp { text, .. }
        | ValueEnvelopeV2::Json { text, .. } => Ok(SqliteValue::Text(text.clone())),
        ValueEnvelopeV2::Float64 { text, .. } => {
            if let Ok(f) = text.parse::<f64>() {
                Ok(SqliteValue::Real(f))
            } else {
                Ok(SqliteValue::Text(text.clone()))
            }
        }
        ValueEnvelopeV2::Blob { preview_hex, .. } => Ok(SqliteValue::Text(preview_hex.clone())),
    }
}

fn envelope_to_text_param(val: &ValueEnvelopeV2) -> Option<String> {
    match val {
        ValueEnvelopeV2::Null { .. } => None,
        ValueEnvelopeV2::Int64 { text, .. }
        | ValueEnvelopeV2::UInt64 { text }
        | ValueEnvelopeV2::Decimal { text, .. }
        | ValueEnvelopeV2::Float64 { text, .. }
        | ValueEnvelopeV2::Text { text }
        | ValueEnvelopeV2::Uuid { text }
        | ValueEnvelopeV2::Timestamp { text, .. }
        | ValueEnvelopeV2::Json { text, .. } => Some(text.clone()),
        ValueEnvelopeV2::Blob { preview_hex, .. } => Some(preview_hex.clone()),
    }
}

fn detect_mime_hint(bytes: &[u8]) -> Option<String> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png".into());
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg".into());
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif".into());
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp".into());
    }
    if bytes.starts_with(b"%PDF-") {
        return Some("application/pdf".into());
    }
    if bytes.starts_with(&[0x50, 0x4B, 0x03, 0x04]) {
        return Some("application/zip".into());
    }
    if bytes.starts_with(&[0x1F, 0x8B]) {
        return Some("application/gzip".into());
    }
    if std::str::from_utf8(bytes).is_ok() {
        return Some("text/plain; charset=utf-8".into());
    }
    Some("application/octet-stream".into())
}

fn bytes_to_hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut hex = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

/// Foreign-key Peek: executes a parameterized read-only lookup on the referenced table and
/// enforces `MaskingPolicy` with `MaskAction::ForeignKeyPeek` on every returned row.
pub async fn fk_peek_with_stores(
    registry: &ConnectionRegistry,
    masking: &dyn MaskingPolicy,
    request: FkPeekRequest,
) -> Result<FkPeekResponse, ApiError> {
    if matches!(request.lookup_value, ValueEnvelopeV2::Null { .. }) {
        return Ok(FkPeekResponse {
            target_table: request.target_table,
            target_column: request.target_column,
            columns: Vec::new(),
            rows: Vec::new(),
            total_matched: 0,
            elapsed_ms: 0,
        });
    }

    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let cfg = registry.get_config(&lease.conn_id)?;
    let driver = registry.driver_for_lease(&lease)?;
    let limit = request.limit.unwrap_or(5).clamp(1, MAX_FK_PEEK_LIMIT);
    let qname = QualifiedName {
        schema: request.target_schema.clone(),
        name: request.target_table.clone(),
    };
    let table_sql = qualified_table_sql(cfg.engine, &qname)?;
    let col_sql = quote_ident_for_engine(cfg.engine, &request.target_column)?;

    let started = Instant::now();
    let (columns, raw_rows) = match driver.as_ref() {
        EngineDriver::Sqlite(_) => {
            let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
            let param = envelope_to_sqlite_param(&request.lookup_value)?;
            let sql = format!("SELECT * FROM {table_sql} WHERE {col_sql} = ?1 LIMIT {limit}");
            tokio::task::spawn_blocking(
                move || -> Result<(Vec<ColumnMeta>, Vec<Vec<ValueEnvelopeV2>>), ApiError> {
                    let conn = open_readonly_worker_conn(&db_path)
                        .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
                    let decls = collect_sqlite_declared_types_for_sql(&conn, &sql);
                    let mut stmt = conn
                        .prepare(&sql)
                        .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
                    let cols: Vec<ColumnMeta> = (0..stmt.column_count())
                        .map(|idx| {
                            let name = stmt.column_name(idx).unwrap_or("col").to_string();
                            let decl = decls.get(&name).cloned();
                            ColumnMeta {
                                name,
                                data_type: decl.unwrap_or_else(|| "TEXT".into()),
                                nullable: true,
                                is_primary_key: false,
                            }
                        })
                        .collect();
                    let col_decls: Vec<Option<String>> =
                        cols.iter().map(|c| decls.get(&c.name).cloned()).collect();
                    let mut rows_iter = stmt
                        .query([param])
                        .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
                    let mut out_rows = Vec::new();
                    while let Some(row) = rows_iter
                        .next()
                        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?
                    {
                        let mut cells = Vec::with_capacity(col_decls.len());
                        for (idx, decl) in col_decls.iter().enumerate() {
                            let vr = row
                                .get_ref(idx)
                                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
                            cells.push(value_ref_to_envelope_v2(vr, decl.as_deref()));
                        }
                        out_rows.push(cells);
                    }
                    Ok((cols, out_rows))
                },
            )
            .await
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))??
        }
        EngineDriver::Postgres(pg) => {
            let pool = pg.query_pool(&lease.conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("PostgreSQL pool closed for '{}'", lease.conn_id),
                )
            })?;
            let param_text = envelope_to_text_param(&request.lookup_value).unwrap_or_default();
            let sql = format!(
                "SELECT * FROM {table_sql} WHERE CAST({col_sql} AS TEXT) = $1 LIMIT {limit}"
            );
            let pg_rows = sqlx::query(&sql)
                .bind(param_text)
                .fetch_all(&pool)
                .await
                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
            let cols: Vec<ColumnMeta> = pg_rows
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
            let mut out_rows = Vec::with_capacity(pg_rows.len());
            for row in &pg_rows {
                let mut cells = Vec::with_capacity(row.columns().len());
                for idx in 0..row.columns().len() {
                    cells.push(pg_row_value_to_envelope_v2(row, idx).map_err(ApiError::from)?);
                }
                out_rows.push(cells);
            }
            (cols, out_rows)
        }
        EngineDriver::Mysql(my) => {
            let pool = my.query_pool(&lease.conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("MySQL pool closed for '{}'", lease.conn_id),
                )
            })?;
            let param_text = envelope_to_text_param(&request.lookup_value).unwrap_or_default();
            let sql = format!("SELECT * FROM {table_sql} WHERE {col_sql} = ? LIMIT {limit}");
            let my_rows = sqlx::query(&sql)
                .bind(param_text)
                .fetch_all(&pool)
                .await
                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
            let cols: Vec<ColumnMeta> = my_rows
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
            let mut out_rows = Vec::with_capacity(my_rows.len());
            for row in &my_rows {
                let mut cells = Vec::with_capacity(row.columns().len());
                for idx in 0..row.columns().len() {
                    cells.push(mysql_row_value_to_envelope_v2(row, idx).map_err(ApiError::from)?);
                }
                out_rows.push(cells);
            }
            (cols, out_rows)
        }
    };

    let mask_ctx = MaskingContext {
        conn_id: lease.conn_id.clone(),
        table_name: Some(request.target_table.clone()),
        row_key: None,
        owner_id: request.owner_id,
        action: MaskAction::ForeignKeyPeek,
        reveal_token: None,
        export_unmasked_authorized: false,
    };

    let mut masked_rows = Vec::with_capacity(raw_rows.len());
    for cells in raw_rows {
        let masked = masking
            .apply(
                &mask_ctx,
                OwnedRow {
                    columns: columns.clone(),
                    cells,
                },
            )
            .map_err(ApiError::from)?;
        masked_rows.push(masked.cells);
    }

    let total_matched = masked_rows.len();
    Ok(FkPeekResponse {
        target_table: request.target_table,
        target_column: request.target_column,
        columns,
        rows: masked_rows,
        total_matched,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// On-demand full BLOB reader keyed by primary key. Enforces `ConnectionRegistry` lease and
/// refuses raw binary dump for columns classified as `Secret` / `Token` by `MaskingPolicy`.
pub async fn read_blob_with_stores(
    registry: &ConnectionRegistry,
    masking: &dyn MaskingPolicy,
    request: ReadBlobRequest,
) -> Result<ReadBlobResponse, ApiError> {
    if request.primary_key.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "primaryKey is required to read full BLOB cell",
        ));
    }

    // Refuse raw binary extraction for secret/token columns via MaskingPolicy
    let probe_col = ColumnMeta {
        name: request.column.clone(),
        data_type: "BLOB".into(),
        nullable: true,
        is_primary_key: false,
    };
    let pii_class = masking.classify(
        &probe_col,
        &ValueEnvelopeV2::Blob {
            byte_len: 1,
            preview_hex: "00".into(),
            truncated: false,
        },
    );
    if matches!(pii_class, PiiClass::Secret | PiiClass::Token) {
        return Err(ApiError::new(
            ErrorCode::PiiRevealDenied,
            format!(
                "BLOB column '{}' is classified as {:?}; raw binary inspection is blocked by MaskingPolicy",
                request.column, pii_class
            ),
        ));
    }

    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let cfg = registry.get_config(&lease.conn_id)?;
    let driver = registry.driver_for_lease(&lease)?;
    let max_bytes = request
        .max_bytes
        .unwrap_or(DEFAULT_BLOB_MAX_BYTES)
        .clamp(1, HARD_BLOB_MAX_BYTES);

    let table_sql = qualified_table_sql(cfg.engine, &request.table)?;
    let col_sql = quote_ident_for_engine(cfg.engine, &request.column)?;

    let raw_bytes: Vec<u8> = match driver.as_ref() {
        EngineDriver::Sqlite(_) => {
            let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
            let mut preds = Vec::with_capacity(request.primary_key.len());
            let mut params = Vec::with_capacity(request.primary_key.len());
            for (idx, kv) in request.primary_key.iter().enumerate() {
                let qk = quote_ident_for_engine(EngineKind::Sqlite, &kv.column)?;
                preds.push(format!("{qk} = ?{}", idx + 1));
                params.push(envelope_to_sqlite_param(&kv.value)?);
            }
            let sql = format!(
                "SELECT {col_sql} FROM {table_sql} WHERE {} LIMIT 1",
                preds.join(" AND ")
            );
            tokio::task::spawn_blocking(move || -> Result<Vec<u8>, ApiError> {
                let conn = open_readonly_worker_conn(&db_path)
                    .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
                let mut stmt = conn
                    .prepare(&sql)
                    .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
                let mut rows = stmt
                    .query(rusqlite::params_from_iter(params.iter()))
                    .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
                let Some(row) = rows
                    .next()
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?
                else {
                    return Err(ApiError::new(
                        ErrorCode::InvalidRequest,
                        "row not found for primary key",
                    ));
                };
                match row
                    .get_ref(0)
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?
                {
                    rusqlite::types::ValueRef::Blob(b) => Ok(b.to_vec()),
                    rusqlite::types::ValueRef::Text(t) => Ok(t.to_vec()),
                    rusqlite::types::ValueRef::Null => Ok(Vec::new()),
                    other => Ok(format!("{other:?}").into_bytes()),
                }
            })
            .await
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))??
        }
        EngineDriver::Postgres(pg) => {
            let pool = pg.query_pool(&lease.conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("PostgreSQL pool closed for '{}'", lease.conn_id),
                )
            })?;
            let mut preds = Vec::with_capacity(request.primary_key.len());
            for (idx, kv) in request.primary_key.iter().enumerate() {
                let qk = quote_ident_for_engine(EngineKind::Postgres, &kv.column)?;
                preds.push(format!("CAST({qk} AS TEXT) = ${}", idx + 1));
            }
            let sql = format!(
                "SELECT {col_sql} FROM {table_sql} WHERE {} LIMIT 1",
                preds.join(" AND ")
            );
            let mut q = sqlx::query(&sql);
            for kv in &request.primary_key {
                q = q.bind(envelope_to_text_param(&kv.value).unwrap_or_default());
            }
            let row = q
                .fetch_optional(&pool)
                .await
                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?
                .ok_or_else(|| {
                    ApiError::new(ErrorCode::InvalidRequest, "row not found for primary key")
                })?;
            row.try_get::<Vec<u8>, _>(0).unwrap_or_default()
        }
        EngineDriver::Mysql(my) => {
            let pool = my.query_pool(&lease.conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("MySQL pool closed for '{}'", lease.conn_id),
                )
            })?;
            let mut preds = Vec::with_capacity(request.primary_key.len());
            for kv in &request.primary_key {
                let qk = quote_ident_for_engine(EngineKind::Mysql, &kv.column)?;
                preds.push(format!("{qk} = ?"));
            }
            let sql = format!(
                "SELECT {col_sql} FROM {table_sql} WHERE {} LIMIT 1",
                preds.join(" AND ")
            );
            let mut q = sqlx::query(&sql);
            for kv in &request.primary_key {
                q = q.bind(envelope_to_text_param(&kv.value).unwrap_or_default());
            }
            let row = q
                .fetch_optional(&pool)
                .await
                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?
                .ok_or_else(|| {
                    ApiError::new(ErrorCode::InvalidRequest, "row not found for primary key")
                })?;
            row.try_get::<Vec<u8>, _>(0).unwrap_or_default()
        }
    };

    let byte_len = raw_bytes.len();
    let truncated = byte_len > max_bytes;
    let slice = &raw_bytes[..byte_len.min(max_bytes)];
    let mime_hint = detect_mime_hint(slice);
    let utf8_preview = std::str::from_utf8(slice)
        .ok()
        .map(|s| s.chars().take(4096).collect::<String>());

    Ok(ReadBlobResponse {
        column: request.column,
        byte_len,
        returned_bytes: slice.len(),
        truncated,
        hex: bytes_to_hex(slice),
        utf8_preview,
        mime_hint,
    })
}

/// Computes exact table (or filtered) row count via `DefaultSqlGuard`-verified `SELECT COUNT(*)`.
pub async fn table_count_with_registry(
    registry: &ConnectionRegistry,
    request: TableCountRequest,
) -> Result<TableCountResponse, ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let cfg = registry.get_config(&lease.conn_id)?;
    let driver = registry.driver_for_lease(&lease)?;
    let table_sql = qualified_table_sql(cfg.engine, &request.table)?;
    let sql = match request
        .where_sql
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(w) => format!("SELECT COUNT(*) FROM {table_sql} WHERE ({w})"),
        None => format!("SELECT COUNT(*) FROM {table_sql}"),
    };

    let dialect = match cfg.engine {
        EngineKind::Sqlite => SqlDialect::Sqlite,
        EngineKind::Mysql => SqlDialect::Mysql,
        EngineKind::Postgres => SqlDialect::Postgres,
    };
    DefaultSqlGuard
        .analyze(SqlGuardRequest {
            dialect,
            sql: &sql,
            mode: SqlExecutionMode::ReadOnly,
            allow_multi_statement: false,
        })
        .map_err(ApiError::from)?;

    let started = Instant::now();
    let exact_count: u64 = match driver.as_ref() {
        EngineDriver::Sqlite(_) => {
            let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
            tokio::task::spawn_blocking(move || -> Result<u64, ApiError> {
                let conn = open_readonly_worker_conn(&db_path)
                    .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
                let cnt: i64 = conn
                    .query_row(&sql, [], |r| r.get(0))
                    .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
                Ok(cnt.max(0) as u64)
            })
            .await
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))??
        }
        EngineDriver::Postgres(pg) => {
            let pool = pg.query_pool(&lease.conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("PostgreSQL pool closed for '{}'", lease.conn_id),
                )
            })?;
            let cnt: i64 = sqlx::query_scalar(&sql)
                .fetch_one(&pool)
                .await
                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
            cnt.max(0) as u64
        }
        EngineDriver::Mysql(my) => {
            let pool = my.query_pool(&lease.conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("MySQL pool closed for '{}'", lease.conn_id),
                )
            })?;
            let cnt: i64 = sqlx::query_scalar(&sql)
                .fetch_one(&pool)
                .await
                .map_err(|e| ApiError::new(ErrorCode::InvalidSql, e.to_string()))?;
            cnt.max(0) as u64
        }
    };

    Ok(TableCountResponse {
        exact_count,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

#[tauri::command]
pub async fn grid_fk_peek(
    registry: State<'_, Arc<ConnectionRegistry>>,
    masking: State<'_, Arc<DefaultMaskingPolicy>>,
    request: FkPeekRequest,
) -> Result<FkPeekResponse, ApiError> {
    fk_peek_with_stores(registry.as_ref(), masking.as_ref(), request).await
}

#[tauri::command]
pub async fn grid_read_blob(
    registry: State<'_, Arc<ConnectionRegistry>>,
    masking: State<'_, Arc<DefaultMaskingPolicy>>,
    request: ReadBlobRequest,
) -> Result<ReadBlobResponse, ApiError> {
    read_blob_with_stores(registry.as_ref(), masking.as_ref(), request).await
}

#[tauri::command]
pub async fn grid_table_count(
    registry: State<'_, Arc<ConnectionRegistry>>,
    request: TableCountRequest,
) -> Result<TableCountResponse, ApiError> {
    table_count_with_registry(registry.as_ref(), request).await
}
