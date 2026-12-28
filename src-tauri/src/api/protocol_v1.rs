use crate::protocol::TerminalStatus;
use serde::{Deserialize, Serialize};

pub const QUERY_PROTOCOL_VERSION: u16 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    Forbidden,
    InvalidRequest,
    InvalidSql,
    SqlParseFailed,
    SqlWriteBlocked,
    MultiStatementBlocked,
    DangerousSqlConfirmationRequired,
    StaleGeneration,
    TaskNotFound,
    InvalidAck,
    TaskTerminal,
    AckTimeout,
    CancelNotSupported,
    CancelSignalFailed,
    ConnectionFailed,
    ConnectionClosed,
    SshTunnelFailed,
    ProxyFailed,
    TlsConfigInvalid,
    FileNotFound,
    CredentialStoreUnavailable,
    CredentialNotFound,
    InvalidUri,
    UnsupportedEngine,
    UnsupportedCapability,
    TypeRange,
    PrecisionLoss,
    UnsupportedValue,
    Conflict,
    PiiRevealDenied,
    ExportPathDenied,
    ImportParseFailed,
    ImportConflict,
    MigrationInvalid,
    AuditWriteFailed,
    CommitOutcomeUnknown,
    OperationTimeout,
    Internal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiError {
    pub code: ErrorCode,
    pub message: String,
    pub request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}

impl ApiError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            request_id: uuid::Uuid::new_v4().to_string(),
            details: None,
        }
    }

    pub fn with_details(mut self, details: serde_json::Value) -> Self {
        self.details = Some(details);
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FloatSpecial {
    NaN,
    PositiveInfinity,
    NegativeInfinity,
}

/// Lossless high-precision cell value protocol introduced for `query_v1_*`.
/// All 64-bit integers and arbitrary-precision decimals remain canonical strings across IPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ValueEnvelopeV2 {
    #[serde(rename_all = "camelCase")]
    Null { nullable: bool },
    #[serde(rename_all = "camelCase")]
    Int64 { text: String, signed: bool },
    #[serde(rename_all = "camelCase")]
    UInt64 { text: String },
    #[serde(rename_all = "camelCase")]
    Decimal {
        text: String,
        precision: Option<u16>,
        scale: Option<u16>,
    },
    #[serde(rename_all = "camelCase")]
    Float64 {
        text: String,
        special: Option<FloatSpecial>,
        #[serde(default)]
        precision_unknown: bool,
    },
    #[serde(rename_all = "camelCase")]
    Text { text: String },
    #[serde(rename_all = "camelCase")]
    Uuid { text: String },
    #[serde(rename_all = "camelCase")]
    Timestamp {
        text: String,
        offset_minutes: Option<i32>,
    },
    #[serde(rename_all = "camelCase")]
    Json { text: String, binary: bool },
    #[serde(rename_all = "camelCase")]
    Blob {
        byte_len: u64,
        preview_hex: String,
        truncated: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PageMode {
    Offset,
    Keyset,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageRequest {
    pub mode: PageMode,
    pub limit: u32,
    #[serde(default)]
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryRequest {
    pub protocol_version: u16,
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub sql: String,
    pub page: PageRequest,
    pub read_only: bool,
    #[serde(default)]
    pub ack_timeout_ms: Option<u64>,
    #[serde(default)]
    pub max_rows_per_chunk: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryV1StartResponse {
    pub protocol_version: u16,
    pub task_id: String,
    pub conn_id: String,
    pub generation: u64,
    pub max_in_flight: u64,
    pub max_rows_per_chunk: usize,
    pub max_chunk_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryV1AckRequest {
    pub protocol_version: u16,
    pub task_id: String,
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub ack_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryV1AckResponse {
    pub protocol_version: u16,
    pub task_id: String,
    pub accepted_seq: u64,
    pub in_flight: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryV1CancelRequest {
    pub protocol_version: u16,
    pub task_id: String,
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryV1CancelAck {
    pub protocol_version: u16,
    pub task_id: String,
    pub state: crate::protocol::CancelState,
}

/// Object-safe delivery sink abstracting `tauri::ipc::Channel<QueryStreamEventV1>`.
pub trait QueryV1Sink: Send + Sync + 'static {
    fn send(&self, event: QueryStreamEventV1) -> Result<(), String>;
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum QueryStreamEventV1 {
    #[serde(rename_all = "camelCase")]
    Chunk {
        protocol_version: u16,
        task_id: String,
        conn_id: String,
        conn_generation: u64,
        seq: u64,
        columns: Vec<String>,
        rows: Vec<Vec<ValueEnvelopeV2>>,
        byte_size: usize,
    },
    #[serde(rename_all = "camelCase")]
    Terminal {
        protocol_version: u16,
        task_id: String,
        conn_id: String,
        conn_generation: u64,
        status: TerminalStatus,
        total_rows: u64,
        total_chunks: u64,
        reason: Option<String>,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{StreamEvent, ValueEnvelope};

    #[test]
    fn frozen_spike1_protocol_json_shape_unchanged() {
        let old_val = ValueEnvelope::Int64 {
            text: "1871549203847000001".to_string(),
        };
        let v_json = serde_json::to_value(&old_val).unwrap();
        assert_eq!(
            v_json,
            serde_json::json!({ "kind": "Int64", "text": "1871549203847000001" })
        );

        let old_ev = StreamEvent::Terminal {
            task_id: "t-1".to_string(),
            conn_generation: 1,
            status: TerminalStatus::Completed,
            total_rows: 100_000,
            total_chunks: 200,
            reason: None,
        };
        let ev_json = serde_json::to_value(&old_ev).unwrap();
        assert_eq!(ev_json["event"], "terminal");
        assert_eq!(ev_json["taskId"], "t-1");
        assert_eq!(ev_json["connGeneration"], 1);
        assert_eq!(ev_json["status"], "Completed");
        assert_eq!(ev_json["totalRows"], 100_000);
        assert_eq!(ev_json["totalChunks"], 200);
    }

    #[test]
    fn protocol_v1_envelope_and_request_serde_round_trip() {
        let samples = vec![
            ValueEnvelopeV2::Null { nullable: true },
            ValueEnvelopeV2::Int64 {
                text: "-9223372036854775808".into(),
                signed: true,
            },
            ValueEnvelopeV2::UInt64 {
                text: "18446744073709551615".into(),
            },
            ValueEnvelopeV2::Decimal {
                text: "99999999999999999999.999999999999999999".into(),
                precision: Some(38),
                scale: Some(18),
            },
            ValueEnvelopeV2::Float64 {
                text: "NaN".into(),
                special: Some(FloatSpecial::NaN),
                precision_unknown: true,
            },
            ValueEnvelopeV2::Text {
                text: "hello".into(),
            },
            ValueEnvelopeV2::Uuid {
                text: "550e8400-e29b-41d4-a716-446655440000".into(),
            },
            ValueEnvelopeV2::Timestamp {
                text: "2026-12-25T00:08:00+08:00".into(),
                offset_minutes: Some(480),
            },
            ValueEnvelopeV2::Json {
                text: "{\"k\":1}".into(),
                binary: true,
            },
            ValueEnvelopeV2::Blob {
                byte_len: 1024,
                preview_hex: "deadbeef".into(),
                truncated: true,
            },
        ];

        for item in &samples {
            let encoded = serde_json::to_string(item).unwrap();
            let decoded: ValueEnvelopeV2 = serde_json::from_str(&encoded).unwrap();
            assert_eq!(&decoded, item);
        }

        // Verify exact camelCase wire keys expected by TypeScript
        let ts_json = serde_json::to_value(&samples[7]).unwrap();
        assert_eq!(ts_json["kind"], "timestamp");
        assert_eq!(ts_json["offsetMinutes"], 480);

        let blob_json = serde_json::to_value(&samples[9]).unwrap();
        assert_eq!(blob_json["kind"], "blob");
        assert_eq!(blob_json["byteLen"], 1024);
        assert_eq!(blob_json["previewHex"], "deadbeef");
        assert_eq!(blob_json["truncated"], true);

        let req = QueryRequest {
            protocol_version: QUERY_PROTOCOL_VERSION,
            conn_id: "conn-1".into(),
            generation: 1,
            owner_id: "tab-1".into(),
            sql: "SELECT 1".into(),
            page: PageRequest {
                mode: PageMode::Keyset,
                limit: 500,
                cursor: None,
            },
            read_only: true,
            ack_timeout_ms: Some(15_000),
            max_rows_per_chunk: Some(500),
        };
        let req_val = serde_json::to_value(&req).unwrap();
        assert_eq!(req_val["protocolVersion"], 1);
        assert_eq!(req_val["connId"], "conn-1");
        assert_eq!(req_val["page"]["mode"], "keyset");
        let req_back: QueryRequest = serde_json::from_value(req_val).unwrap();
        assert_eq!(req_back, req);

        let err = ApiError::new(ErrorCode::PrecisionLoss, "scale exceeds column bound");
        let err_val = serde_json::to_value(&err).unwrap();
        assert_eq!(err_val["code"], "PRECISION_LOSS");
        assert!(err_val["requestId"].is_string());

        let chunk_ev = QueryStreamEventV1::Chunk {
            protocol_version: QUERY_PROTOCOL_VERSION,
            task_id: "q-1".into(),
            conn_id: "conn-1".into(),
            conn_generation: 2,
            seq: 0,
            columns: vec!["id".into()],
            rows: vec![vec![ValueEnvelopeV2::Int64 {
                text: "1871549203847000001".into(),
                signed: true,
            }]],
            byte_size: 128,
        };
        let chunk_val = serde_json::to_value(&chunk_ev).unwrap();
        assert_eq!(chunk_val["event"], "chunk");
        assert_eq!(chunk_val["protocolVersion"], 1);
        assert_eq!(chunk_val["taskId"], "q-1");
        assert_eq!(chunk_val["connId"], "conn-1");
        assert_eq!(chunk_val["connGeneration"], 2);
        assert_eq!(chunk_val["seq"], 0);
        assert_eq!(chunk_val["byteSize"], 128);

        let term_ev = QueryStreamEventV1::Terminal {
            protocol_version: QUERY_PROTOCOL_VERSION,
            task_id: "q-1".into(),
            conn_id: "conn-1".into(),
            conn_generation: 2,
            status: TerminalStatus::Completed,
            total_rows: 1,
            total_chunks: 1,
            reason: None,
        };
        let term_val = serde_json::to_value(&term_ev).unwrap();
        assert_eq!(term_val["event"], "terminal");
        assert_eq!(term_val["protocolVersion"], 1);
        assert_eq!(term_val["taskId"], "q-1");
        assert_eq!(term_val["connGeneration"], 2);
        assert_eq!(term_val["status"], "Completed");
        assert_eq!(term_val["totalRows"], 1);
        assert_eq!(term_val["totalChunks"], 1);
    }
}
