use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::drivers::{ConnectionGeneration, ConnectionLease};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use thiserror::Error;
use uuid::Uuid;

/// Hard upper bound for temporary production write capability TTL (15 minutes).
pub const MAX_CAPABILITY_TTL: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityScopeDto {
    pub grid_write: bool,
    pub sql_write: bool,
    pub ddl: bool,
    pub import: bool,
    pub export_unmasked: bool,
}

impl From<CapabilityScope> for CapabilityScopeDto {
    fn from(s: CapabilityScope) -> Self {
        Self {
            grid_write: s.grid_write,
            sql_write: s.sql_write,
            ddl: s.ddl,
            import: s.import,
            export_unmasked: s.export_unmasked,
        }
    }
}

impl From<CapabilityScopeDto> for CapabilityScope {
    fn from(s: CapabilityScopeDto) -> Self {
        Self {
            grid_write: s.grid_write,
            sql_write: s.sql_write,
            ddl: s.ddl,
            import: s.import,
            export_unmasked: s.export_unmasked,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlockProdRequest {
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub reason: String,
    pub ticket: String,
    // Never accept an identity assertion from WebView IPC. Filled only after OS approval.
    #[serde(skip)]
    pub reauth_token: String,
    #[serde(default)]
    pub scopes: Option<CapabilityScopeDto>,
    #[serde(default)]
    pub ttl_seconds: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteCapabilityResponse {
    pub token: String,
    pub conn_id: String,
    pub generation: u64,
    pub scopes: CapabilityScopeDto,
    pub expires_in_seconds: u64,
    pub audit_id: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityScope {
    pub grid_write: bool,
    pub sql_write: bool,
    pub ddl: bool,
    pub import: bool,
    pub export_unmasked: bool,
}

impl CapabilityScope {
    pub fn is_empty(&self) -> bool {
        !(self.grid_write || self.sql_write || self.ddl || self.import || self.export_unmasked)
    }

    pub fn covers(&self, required: CapabilityScope) -> bool {
        (!required.grid_write || self.grid_write)
            && (!required.sql_write || self.sql_write)
            && (!required.ddl || self.ddl)
            && (!required.import || self.import)
            && (!required.export_unmasked || self.export_unmasked)
    }
}

/// Redacted re-authentication token so credentials/tokens never appear in Debug logs.
#[derive(Clone, PartialEq, Eq)]
pub struct ReauthToken(String);

impl ReauthToken {
    pub fn new(token: impl Into<String>) -> Self {
        Self(token.into())
    }

    pub fn is_empty(&self) -> bool {
        self.0.trim().is_empty()
    }
}

impl fmt::Debug for ReauthToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

#[derive(Debug, Clone)]
pub struct WriteCapability {
    pub token_id: String,
    pub conn_id: String,
    pub generation: ConnectionGeneration,
    pub owner_id: String,
    pub window_label: String,
    pub scope: CapabilityScope,
    pub issued_at: Instant,
    pub expires_at: Instant,
    pub audit_id: String,
}

#[derive(Debug, Clone)]
pub struct UnlockRequest {
    pub conn_id: String,
    pub generation: ConnectionGeneration,
    pub owner_id: String,
    pub window_label: String,
    pub scope: CapabilityScope,
    pub ttl: Duration,
    pub reason: String,
    pub ticket: String,
    pub reauth_token: ReauthToken,
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum SecurityError {
    #[error("invalid unlock request: {0}")]
    InvalidRequest(String),
    #[error("stale connection generation: expected {expected}, got {actual}")]
    StaleGeneration { expected: u64, actual: u64 },
    #[error("write capability scope insufficient")]
    InsufficientScope,
    #[error("write capability denied: {0}")]
    Forbidden(String),
}

impl From<SecurityError> for ApiError {
    fn from(err: SecurityError) -> Self {
        let code = match &err {
            SecurityError::InvalidRequest(_) => ErrorCode::InvalidRequest,
            SecurityError::StaleGeneration { .. } => ErrorCode::StaleGeneration,
            SecurityError::InsufficientScope => ErrorCode::UnsupportedCapability,
            SecurityError::Forbidden(_) => ErrorCode::Forbidden,
        };
        ApiError::new(code, err.to_string())
    }
}

pub trait CapabilityStore: Send + Sync {
    fn issue(&self, req: UnlockRequest) -> Result<WriteCapability, SecurityError>;
    fn verify(
        &self,
        cap: &WriteCapability,
        conn: &ConnectionLease,
        owner_id: &str,
        window_label: &str,
        required: CapabilityScope,
    ) -> Result<(), SecurityError>;
    fn verify_token(
        &self,
        token_id: &str,
        conn: &ConnectionLease,
        owner_id: &str,
        window_label: &str,
        required: CapabilityScope,
    ) -> Result<WriteCapability, SecurityError>;
    fn revoke(&self, conn_id: &str, generation: ConnectionGeneration);
    fn revoke_window(&self, window_label: &str);
}

#[derive(Default)]
pub struct InMemoryCapabilityStore {
    tokens: Mutex<HashMap<String, WriteCapability>>,
}

impl InMemoryCapabilityStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn active_count(&self) -> usize {
        self.tokens.lock().unwrap().len()
    }
}

impl CapabilityStore for InMemoryCapabilityStore {
    fn issue(&self, req: UnlockRequest) -> Result<WriteCapability, SecurityError> {
        if req.conn_id.trim().is_empty() {
            return Err(SecurityError::InvalidRequest(
                "conn_id must not be empty".into(),
            ));
        }
        if req.owner_id.trim().is_empty() {
            return Err(SecurityError::InvalidRequest(
                "owner_id must not be empty".into(),
            ));
        }
        if req.window_label.trim().is_empty() {
            return Err(SecurityError::InvalidRequest(
                "window_label must not be empty".into(),
            ));
        }
        if req.scope.is_empty() {
            return Err(SecurityError::InvalidRequest(
                "capability scope must grant at least one permission".into(),
            ));
        }
        if req.ttl.is_zero() || req.ttl > MAX_CAPABILITY_TTL {
            return Err(SecurityError::InvalidRequest(format!(
                "ttl must be within 1ms..={}s",
                MAX_CAPABILITY_TTL.as_secs()
            )));
        }
        if req.reason.trim().len() < 3 {
            return Err(SecurityError::InvalidRequest(
                "unlock reason must be at least 3 characters".into(),
            ));
        }
        if req.ticket.trim().len() < 3 {
            return Err(SecurityError::InvalidRequest(
                "ticket reference must be at least 3 characters".into(),
            ));
        }
        if req.reauth_token.is_empty() {
            return Err(SecurityError::Forbidden(
                "re-authentication token is required for temporary unlock".into(),
            ));
        }

        // Monotonic clock only — never depends on wall-clock SystemTime
        let issued_at = Instant::now();
        let expires_at = issued_at + req.ttl;
        let cap = WriteCapability {
            token_id: Uuid::new_v4().to_string(),
            conn_id: req.conn_id,
            generation: req.generation,
            owner_id: req.owner_id,
            window_label: req.window_label,
            scope: req.scope,
            issued_at,
            expires_at,
            audit_id: Uuid::new_v4().to_string(),
        };

        self.tokens
            .lock()
            .unwrap()
            .insert(cap.token_id.clone(), cap.clone());
        Ok(cap)
    }

    fn verify(
        &self,
        cap: &WriteCapability,
        conn: &ConnectionLease,
        owner_id: &str,
        window_label: &str,
        required: CapabilityScope,
    ) -> Result<(), SecurityError> {
        self.verify_token(&cap.token_id, conn, owner_id, window_label, required)
            .map(|_| ())
    }

    fn verify_token(
        &self,
        token_id: &str,
        conn: &ConnectionLease,
        owner_id: &str,
        window_label: &str,
        required: CapabilityScope,
    ) -> Result<WriteCapability, SecurityError> {
        if token_id.trim().is_empty() {
            return Err(SecurityError::Forbidden(
                "missing write capability token".into(),
            ));
        }
        if required.is_empty() {
            return Err(SecurityError::InvalidRequest(
                "required capability scope must not be empty".into(),
            ));
        }

        let mut map = self.tokens.lock().unwrap();
        let stored = map.get(token_id).cloned().ok_or_else(|| {
            SecurityError::Forbidden("write capability unknown or revoked".into())
        })?;

        // Check monotonic expiry first and prune expired token immediately
        if Instant::now() >= stored.expires_at {
            map.remove(token_id);
            return Err(SecurityError::Forbidden("write capability expired".into()));
        }

        if stored.conn_id != conn.conn_id {
            return Err(SecurityError::Forbidden(
                "write capability bound to a different connection".into(),
            ));
        }
        if stored.generation != conn.generation {
            return Err(SecurityError::StaleGeneration {
                expected: stored.generation.0,
                actual: conn.generation.0,
            });
        }
        if stored.owner_id != owner_id {
            return Err(SecurityError::Forbidden(
                "write capability bound to a different owner".into(),
            ));
        }
        if stored.window_label != window_label {
            return Err(SecurityError::Forbidden(
                "write capability bound to a different window".into(),
            ));
        }
        if !stored.scope.covers(required) {
            return Err(SecurityError::InsufficientScope);
        }

        Ok(stored)
    }

    fn revoke(&self, conn_id: &str, generation: ConnectionGeneration) {
        let mut map = self.tokens.lock().unwrap();
        map.retain(|_, cap| !(cap.conn_id == conn_id && cap.generation == generation));
    }

    fn revoke_window(&self, window_label: &str) {
        let mut map = self.tokens.lock().unwrap();
        map.retain(|_, cap| cap.window_label != window_label);
    }
}
