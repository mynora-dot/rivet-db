use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::drivers::EngineKind;
use crate::security::sql_guard::{redact_sql_literals, SqlDialect};
use crate::storage::meta::{
    MetaStore, NewQueryHistoryRecord, QueryHistoryRecord, SavedQueryRecord,
};
use serde::{Deserialize, Deserializer, Serialize};
use std::sync::Arc;
use tauri::State;

/// Distinguishes omitted JSON field (`None`) from explicit JSON `null` (`Some(None)`)
/// and explicit value (`Some(Some(val))`) so partial updates never overwrite omitted metadata (R6-04).
fn deserialize_optional_nullable<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::<T>::deserialize(deserializer)?))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedQueryDto {
    pub id: String,
    pub conn_id: Option<String>,
    pub title: String,
    pub sql_text: String,
    pub folder: Option<String>,
    pub pinned: bool,
    pub created_at: String,
    pub updated_at: String,
}

impl From<SavedQueryRecord> for SavedQueryDto {
    fn from(r: SavedQueryRecord) -> Self {
        Self {
            id: r.id,
            conn_id: r.connection_id,
            title: r.title,
            sql_text: r.sql_text,
            folder: r.folder,
            pinned: r.pinned,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveQueryRequest {
    #[serde(default)]
    pub id: Option<String>,
    pub conn_id: Option<String>,
    pub title: String,
    pub sql_text: String,
    #[serde(default, deserialize_with = "deserialize_optional_nullable")]
    pub folder: Option<Option<String>>,
    #[serde(default)]
    pub pinned: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErLayoutGetRequest {
    pub conn_id: String,
    pub schema_hash: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErLayoutSaveRequest {
    pub conn_id: String,
    pub schema_hash: String,
    pub layout_json: String,
}

#[tauri::command]
pub fn saved_query_list(
    meta: State<'_, Arc<MetaStore>>,
    conn_id: Option<String>,
) -> Result<Vec<SavedQueryDto>, ApiError> {
    let items = meta
        .list_saved_queries(conn_id.as_deref())
        .map_err(ApiError::from)?;
    Ok(items.into_iter().map(SavedQueryDto::from).collect())
}

#[tauri::command]
pub fn saved_query_save(
    meta: State<'_, Arc<MetaStore>>,
    request: SaveQueryRequest,
) -> Result<SavedQueryDto, ApiError> {
    let title = request.title.trim();
    let sql_text = request.sql_text.trim();
    if title.is_empty() || sql_text.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "saved query title and sqlText must be non-empty",
        ));
    }
    let existing_id = request
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let rec = if let Some(id) = existing_id {
        let folder_patch: Option<Option<&str>> = request.folder.as_ref().map(|opt| opt.as_deref());
        meta.update_saved_query(
            id,
            request.conn_id.as_deref(),
            title,
            sql_text,
            folder_patch,
            request.pinned,
        )
        .map_err(ApiError::from)?
    } else {
        let folder_init = request.folder.as_ref().and_then(|opt| opt.as_deref());
        meta.insert_saved_query(
            request.conn_id.as_deref(),
            title,
            sql_text,
            folder_init,
            request.pinned.unwrap_or(false),
        )
        .map_err(ApiError::from)?
    };
    Ok(SavedQueryDto::from(rec))
}

#[tauri::command]
pub fn saved_query_delete(meta: State<'_, Arc<MetaStore>>, id: String) -> Result<(), ApiError> {
    meta.delete_saved_query(&id).map_err(ApiError::from)
}

#[tauri::command]
pub fn er_layout_get(
    meta: State<'_, Arc<MetaStore>>,
    request: ErLayoutGetRequest,
) -> Result<Option<String>, ApiError> {
    if request.conn_id.trim().is_empty() || request.schema_hash.trim().is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "connId and schemaHash are required",
        ));
    }
    meta.get_er_layout(&request.conn_id, &request.schema_hash)
        .map_err(ApiError::from)
}

#[tauri::command]
pub fn er_layout_save(
    meta: State<'_, Arc<MetaStore>>,
    request: ErLayoutSaveRequest,
) -> Result<(), ApiError> {
    if request.conn_id.trim().is_empty() || request.schema_hash.trim().is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "connId and schemaHash are required",
        ));
    }
    // Validate JSON syntax before storing
    serde_json::from_str::<serde_json::Value>(&request.layout_json).map_err(|e| {
        ApiError::new(
            ErrorCode::InvalidRequest,
            format!("invalid ER layout JSON: {e}"),
        )
    })?;
    meta.save_er_layout(&request.conn_id, &request.schema_hash, &request.layout_json)
        .map_err(ApiError::from)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryHistoryDto {
    pub id: String,
    pub conn_id: Option<String>,
    pub task_id: Option<String>,
    pub generation: u64,
    pub statement_hash: String,
    pub sql_redacted: String,
    pub status: String,
    pub duration_ms: Option<i64>,
    pub rows_returned: Option<i64>,
    pub created_at: String,
}

impl From<QueryHistoryRecord> for QueryHistoryDto {
    fn from(r: QueryHistoryRecord) -> Self {
        Self {
            id: r.id,
            conn_id: r.connection_id,
            task_id: r.task_id,
            generation: r.generation,
            statement_hash: r.statement_hash,
            sql_redacted: r.sql_redacted.unwrap_or_default(),
            status: r.status,
            duration_ms: r.duration_ms,
            rows_returned: r.rows_returned,
            created_at: r.created_at,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryHistoryRecordRequest {
    pub conn_id: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    pub generation: u64,
    #[serde(default)]
    pub engine: Option<EngineKind>,
    pub sql: String,
    pub status: String,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub rows_returned: Option<i64>,
}

pub fn record_query_history_with_meta(
    meta: &MetaStore,
    request: &QueryHistoryRecordRequest,
) -> Result<QueryHistoryDto, ApiError> {
    let status = match request.status.as_str() {
        "completed" | "cancelled" | "failed" | "blocked" => request.status.as_str(),
        _ => "failed",
    };
    let dialect = match request.engine.unwrap_or(EngineKind::Sqlite) {
        EngineKind::Sqlite => SqlDialect::Sqlite,
        EngineKind::Mysql => SqlDialect::Mysql,
        EngineKind::Postgres => SqlDialect::Postgres,
    };
    // Always re-redact literals in Rust so raw PII literals can never enter rivet_meta.db.
    let (sql_redacted, statement_hash) = redact_sql_literals(dialect, &request.sql);
    let rec = meta
        .insert_query_history(NewQueryHistoryRecord {
            connection_id: request.conn_id.as_deref(),
            task_id: request.task_id.as_deref(),
            generation: request.generation,
            statement_hash: &statement_hash,
            sql_redacted: Some(&sql_redacted),
            status,
            duration_ms: request.duration_ms,
            rows_returned: request.rows_returned,
        })
        .map_err(ApiError::from)?;
    Ok(QueryHistoryDto::from(rec))
}

#[tauri::command]
pub fn query_history_list(
    meta: State<'_, Arc<MetaStore>>,
    conn_id: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<QueryHistoryDto>, ApiError> {
    let items = meta
        .list_query_history_for_conn(conn_id.as_deref(), limit.unwrap_or(100))
        .map_err(ApiError::from)?;
    Ok(items.into_iter().map(QueryHistoryDto::from).collect())
}

#[tauri::command]
pub fn query_history_record(
    meta: State<'_, Arc<MetaStore>>,
    request: QueryHistoryRecordRequest,
) -> Result<QueryHistoryDto, ApiError> {
    record_query_history_with_meta(meta.as_ref(), &request)
}
