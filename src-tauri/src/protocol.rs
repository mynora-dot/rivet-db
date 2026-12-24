use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const MAX_ROWS_PER_CHUNK: usize = 500;
pub const MAX_CHUNK_BYTES: usize = 256 * 1024;
pub const MAX_IN_FLIGHT: u64 = 4;
pub const DEFAULT_ACK_TIMEOUT_MS: u64 = 15_000;
pub const SPIKE_DATASET_ROWS: i64 = 100_000;
pub const SNOWFLAKE_BASE: i64 = 1_871_549_203_847_000_000;

/// Lossless cell value envelope — 64-bit integers are strictly encoded as decimal strings
/// so JavaScript `Number` (IEEE-754 f64) never truncates 19-digit Snowflake IDs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum ValueEnvelope {
    Null,
    Int64 {
        text: String,
    },
    Float64 {
        text: String,
    },
    Text {
        text: String,
    },
    Blob {
        #[serde(rename = "byteLen")]
        byte_len: usize,
        #[serde(rename = "previewHex")]
        preview_hex: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallerContext {
    pub window_label: String,
    pub webview_label: String,
    pub origin: String,
    pub conn_generation: u64,
    pub owner_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskStartRequest {
    pub sql: String,
    pub owner_id: String,
    pub conn_generation: u64,
    #[serde(default)]
    pub ack_timeout_ms: Option<u64>,
    #[serde(default)]
    pub max_rows_per_chunk: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskStartResponse {
    pub task_id: String,
    pub conn_generation: u64,
    pub max_in_flight: u64,
    pub max_rows_per_chunk: usize,
    pub max_chunk_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskAckRequest {
    pub task_id: String,
    pub ack_seq: u64,
    pub owner_id: String,
    pub conn_generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskAckResponse {
    pub task_id: String,
    pub accepted_seq: u64,
    pub in_flight: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskCancelRequest {
    pub task_id: String,
    pub owner_id: String,
    pub conn_generation: u64,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CancelState {
    Signaled,
    AlreadyTerminal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelAck {
    pub task_id: String,
    pub state: CancelState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TerminalStatus {
    Completed,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum StreamEvent {
    #[serde(rename_all = "camelCase")]
    Chunk {
        task_id: String,
        conn_generation: u64,
        seq: u64,
        columns: Vec<String>,
        rows: Vec<Vec<ValueEnvelope>>,
        byte_size: usize,
    },
    #[serde(rename_all = "camelCase")]
    Terminal {
        task_id: String,
        conn_generation: u64,
        status: TerminalStatus,
        total_rows: u64,
        total_chunks: u64,
        reason: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetInfo {
    pub db_path: String,
    pub row_count: i64,
    pub expected_sum: String,
    pub conn_generation: u64,
}

#[derive(Debug, Error, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "code", content = "message")]
pub enum TaskError {
    #[error("forbidden: {0}")]
    Forbidden(String),
    #[error("invalid ack: {0}")]
    InvalidAck(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid request: {0}")]
    InvalidRequest(String),
    #[error("internal error: {0}")]
    Internal(String),
}

/// Object-safe delivery sink abstracting `tauri::ipc::Channel<StreamEvent>` for production and tests.
pub trait StreamSink: Send + Sync + 'static {
    fn send(&self, event: StreamEvent) -> Result<(), String>;
}
