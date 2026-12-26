use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::drivers::value::ValueError;
use thiserror::Error;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum DriverError {
    #[error("connection failed: {0}")]
    ConnectionFailed(String),
    #[error("connection closed: {0}")]
    ConnectionClosed(String),
    #[error("SSH tunnel failed: {0}")]
    SshTunnelFailed(String),
    #[error("proxy failed: {0}")]
    ProxyFailed(String),
    #[error("TLS configuration invalid: {0}")]
    TlsConfigInvalid(String),
    #[error("file not found: {0}")]
    FileNotFound(String),
    #[error("stale connection generation: expected {expected}, got {actual}")]
    StaleGeneration { expected: u64, actual: u64 },
    #[error("cancel not supported: {0}")]
    CancelNotSupported(String),
    #[error("cancel signal failed: {0}")]
    CancelSignalFailed(String),
    #[error("unsupported capability: {0}")]
    UnsupportedCapability(String),
    #[error("invalid request: {0}")]
    InvalidRequest(String),
    #[error("type range error: {0}")]
    TypeRange(String),
    #[error("precision loss error: {0}")]
    PrecisionLoss(String),
    #[error("unsupported value: {0}")]
    UnsupportedValue(String),
    #[error("internal driver error: {0}")]
    Internal(String),
}

impl DriverError {
    pub fn error_code(&self) -> ErrorCode {
        match self {
            Self::ConnectionFailed(_) => ErrorCode::ConnectionFailed,
            Self::ConnectionClosed(_) => ErrorCode::ConnectionClosed,
            Self::SshTunnelFailed(_) => ErrorCode::SshTunnelFailed,
            Self::ProxyFailed(_) => ErrorCode::ProxyFailed,
            Self::TlsConfigInvalid(_) => ErrorCode::TlsConfigInvalid,
            Self::FileNotFound(_) => ErrorCode::FileNotFound,
            Self::StaleGeneration { .. } => ErrorCode::StaleGeneration,
            Self::CancelNotSupported(_) => ErrorCode::CancelNotSupported,
            Self::CancelSignalFailed(_) => ErrorCode::CancelSignalFailed,
            Self::UnsupportedCapability(_) => ErrorCode::UnsupportedCapability,
            Self::InvalidRequest(_) => ErrorCode::InvalidRequest,
            Self::TypeRange(_) => ErrorCode::TypeRange,
            Self::PrecisionLoss(_) => ErrorCode::PrecisionLoss,
            Self::UnsupportedValue(_) => ErrorCode::UnsupportedValue,
            Self::Internal(_) => ErrorCode::Internal,
        }
    }
}

impl From<ValueError> for DriverError {
    fn from(err: ValueError) -> Self {
        match err {
            ValueError::TypeRange(m) => Self::TypeRange(m),
            ValueError::PrecisionLoss(m) => Self::PrecisionLoss(m),
            ValueError::UnsupportedValue(m) => Self::UnsupportedValue(m),
        }
    }
}

impl From<DriverError> for ApiError {
    fn from(err: DriverError) -> Self {
        ApiError::new(err.error_code(), err.to_string())
    }
}

/// Scrubs any embedded `://user:password@` secret segment from error strings before returning or logging.
pub fn redact_connection_error(raw: &str) -> String {
    let mut out = raw.to_string();
    while let Some(scheme_pos) = out.find("://") {
        let after = &out[scheme_pos + 3..];
        if let Some(at_pos) = after.find('@') {
            let userinfo = &after[..at_pos];
            if let Some(colon_pos) = userinfo.find(':') {
                let start = scheme_pos + 3 + colon_pos + 1;
                let end = scheme_pos + 3 + at_pos;
                if &out[start..end] != "[REDACTED]" {
                    out.replace_range(start..end, "[REDACTED]");
                    continue;
                }
            }
        }
        break;
    }
    out
}
