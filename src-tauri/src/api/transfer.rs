use crate::api::protocol_v1::ErrorCode;
use crate::security::sql_guard::QualifiedName;
use serde::{Deserialize, Serialize};

/// Four-state cell representation so CSV imports never conflate absent columns,
/// explicit SQL NULL, empty strings, and concrete string values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", content = "value", rename_all = "camelCase")]
pub enum ImportCell {
    Missing,
    SqlNull,
    EmptyString(String),
    Value(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImportFormat {
    Csv,
    Json,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Csv,
    Json,
    Sql,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictMode {
    Insert,
    Upsert,
    Ignore,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvImportOptions {
    /// Whether literal `NULL` text maps to `ImportCell::SqlNull` (defaults to `false`).
    #[serde(default)]
    pub literal_null_as_sql_null: bool,
    /// Optional custom tokens treated as SQL NULL (e.g. `\\N`).
    #[serde(default)]
    pub null_tokens: Vec<String>,
    #[serde(default = "default_csv_delimiter")]
    pub delimiter: u8,
    #[serde(default = "default_batch_size")]
    pub batch_size: usize,
}

fn default_csv_delimiter() -> u8 {
    b','
}

fn default_batch_size() -> usize {
    500
}

impl Default for CsvImportOptions {
    fn default() -> Self {
        Self {
            literal_null_as_sql_null: false,
            null_tokens: Vec::new(),
            delimiter: b',',
            batch_size: 500,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportRequest {
    #[serde(default)]
    pub task_id: Option<String>,
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub table: QualifiedName,
    pub format: ImportFormat,
    pub source_handle: String,
    pub conflict: ConflictMode,
    pub primary_key_columns: Vec<String>,
    #[serde(default)]
    pub options: CsvImportOptions,
    #[serde(default)]
    pub write_capability: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportRowError {
    pub row_number: usize,
    pub column: Option<String>,
    pub error_code: ErrorCode,
    pub message: String,
    pub retryable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub imported: usize,
    pub updated: usize,
    pub skipped: usize,
    pub failed: usize,
    pub cancelled: bool,
    pub errors: Vec<ImportRowError>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExportMaskMode {
    Masked,
    UnmaskedAuthorized,
}

fn default_csv_null_token() -> String {
    "\\N".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    #[serde(default)]
    pub task_id: Option<String>,
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub table: QualifiedName,
    /// Optional read-only SQL query for direct query result export (validated via Rust `DefaultSqlGuard`).
    /// When absent, exports `SELECT * FROM <table>`.
    #[serde(default)]
    pub sql: Option<String>,
    pub destination_handle: String,
    pub format: ExportFormat,
    pub mask_mode: ExportMaskMode,
    #[serde(default)]
    pub write_capability: Option<String>,
    #[serde(default)]
    pub include_utf8_bom: bool,
    /// Explicit token written for SQL NULL in CSV exports so NULL and empty string `""` stay distinct.
    #[serde(default = "default_csv_null_token")]
    pub csv_null_token: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProgressEvent {
    pub task_id: String,
    pub rows_written: usize,
    pub bytes_written: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub rows_written: usize,
    pub bytes_written: u64,
    pub cancelled: bool,
    pub destination_path: Option<String>,
}
