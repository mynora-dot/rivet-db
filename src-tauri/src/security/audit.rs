use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::security::sql_guard::QualifiedName;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, CHACHA20_POLY1305, NONCE_LEN};
use ring::digest::{digest, SHA256};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use thiserror::Error;

pub const AUDIT_AEAD_MAGIC: &[u8; 8] = b"RVAE0002";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuditAction {
    Query,
    GridCommit,
    Import,
    Export,
    Ddl,
    Unlock,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuditStatus {
    Pending,
    Committed,
    Failed,
    Compensated,
}

impl AuditStatus {
    pub fn as_db_str(self) -> &'static str {
        match self {
            AuditStatus::Pending => "pending",
            AuditStatus::Committed => "committed",
            AuditStatus::Failed => "failed",
            AuditStatus::Compensated => "compensated",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedPayload {
    pub key_ref: String,
    pub ciphertext: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct AuditRecordInput {
    pub audit_id: String,
    pub conn_id: String,
    pub generation: u64,
    pub owner_id_hash: String,
    pub action: AuditAction,
    pub request_hash: String,
    pub target: Option<QualifiedName>,
    pub before: Option<EncryptedPayload>,
    pub after: Option<EncryptedPayload>,
    pub metadata: serde_json::Value,
    pub status: AuditStatus,
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum AuditError {
    #[error("audit write failed: {0}")]
    WriteFailed(String),
}

impl From<AuditError> for ApiError {
    fn from(err: AuditError) -> Self {
        ApiError::new(ErrorCode::AuditWriteFailed, err.to_string())
    }
}

pub trait AuditSink: Send + Sync {
    fn seal_payload(&self, plaintext: &[u8]) -> Result<EncryptedPayload, AuditError>;
    fn append(&self, record: AuditRecordInput) -> Result<(), AuditError>;
    fn update_status(
        &self,
        audit_id: &str,
        status: AuditStatus,
        after: Option<EncryptedPayload>,
    ) -> Result<(), AuditError>;
    fn flush(&self) -> Result<(), AuditError>;
}

/// Deterministic FNV-1a 64-bit owner/request hash so raw identifiers or literals are never logged.
pub fn hash_audit_field(input: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let prime: u64 = 0x0000_0100_0000_01b3;
    for &b in input.as_bytes() {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(prime);
    }
    format!("fnv1a64:{hash:016x}")
}

fn derive_aead_key(key_material: &[u8]) -> Result<LessSafeKey, AuditError> {
    if key_material.is_empty() {
        return Err(AuditError::WriteFailed(
            "audit encryption key material must not be empty".into(),
        ));
    }
    let mut salted = Vec::with_capacity(24 + key_material.len());
    salted.extend_from_slice(b"rivet-audit-aead-v2-key:");
    salted.extend_from_slice(key_material);
    let derived = digest(&SHA256, &salted);
    let unbound = UnboundKey::new(&CHACHA20_POLY1305, derived.as_ref())
        .map_err(|_| AuditError::WriteFailed("failed to construct AEAD key".into()))?;
    Ok(LessSafeKey::new(unbound))
}

/// Seals a before/after audit payload using authenticated ChaCha20-Poly1305 AEAD
/// with a fresh CSPRNG 96-bit nonce per record and `key_ref` bound as AAD.
/// Wire format: `RVAE0002` (8B) || `nonce` (12B) || `ciphertext || poly1305_tag` (N + 16B).
pub fn seal_audit_payload(
    plaintext: &[u8],
    key_ref: impl Into<String>,
    key_material: &[u8],
) -> Result<EncryptedPayload, AuditError> {
    let key_ref = key_ref.into();
    let key = derive_aead_key(key_material)?;

    let rng = SystemRandom::new();
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rng.fill(&mut nonce_bytes)
        .map_err(|_| AuditError::WriteFailed("CSPRNG nonce generation failed".into()))?;
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);

    let mut in_out = plaintext.to_vec();
    key.seal_in_place_append_tag(nonce, Aad::from(key_ref.as_bytes()), &mut in_out)
        .map_err(|_| AuditError::WriteFailed("AEAD seal failed".into()))?;

    let mut ciphertext = Vec::with_capacity(AUDIT_AEAD_MAGIC.len() + NONCE_LEN + in_out.len());
    ciphertext.extend_from_slice(AUDIT_AEAD_MAGIC);
    ciphertext.extend_from_slice(&nonce_bytes);
    ciphertext.extend_from_slice(&in_out);

    Ok(EncryptedPayload {
        key_ref,
        ciphertext,
    })
}

/// Verifies the AEAD authentication tag and decrypts a sealed audit payload.
/// Fails closed on any tampered byte, wrong key, or modified `key_ref` AAD.
pub fn open_audit_payload(
    payload: &EncryptedPayload,
    key_material: &[u8],
) -> Result<Vec<u8>, AuditError> {
    let min_len = AUDIT_AEAD_MAGIC.len() + NONCE_LEN + CHACHA20_POLY1305.tag_len();
    if payload.ciphertext.len() < min_len || &payload.ciphertext[..8] != AUDIT_AEAD_MAGIC {
        return Err(AuditError::WriteFailed(
            "invalid or untrusted audit AEAD payload header".into(),
        ));
    }
    let key = derive_aead_key(key_material)?;
    let mut nonce_bytes = [0u8; NONCE_LEN];
    nonce_bytes.copy_from_slice(&payload.ciphertext[8..8 + NONCE_LEN]);
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);

    let mut in_out = payload.ciphertext[8 + NONCE_LEN..].to_vec();
    let plaintext = key
        .open_in_place(nonce, Aad::from(payload.key_ref.as_bytes()), &mut in_out)
        .map_err(|_| {
            AuditError::WriteFailed("audit AEAD authentication tag verification failed".into())
        })?;
    Ok(plaintext.to_vec())
}

/// Generates a fresh 256-bit random key via OS CSPRNG for audit AEAD encryption.
pub fn generate_audit_key() -> Result<[u8; 32], AuditError> {
    let rng = SystemRandom::new();
    let mut key = [0u8; 32];
    rng.fill(&mut key)
        .map_err(|_| AuditError::WriteFailed("CSPRNG audit key generation failed".into()))?;
    Ok(key)
}

/// Scrubs credentials, URI passwords, API tokens, emails, and single-quoted SQL literals
/// before emitting any error or diagnostic record to tracing/logs.
pub fn redact_log_message(raw: &str) -> String {
    let mut s = crate::drivers::error::redact_connection_error(raw);

    // 1. Scrub single-quoted SQL literals ('secret' -> '?')
    let mut sql_redacted = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\'' {
            i += 1;
            while i < chars.len() {
                if chars[i] == '\'' {
                    if i + 1 < chars.len() && chars[i + 1] == '\'' {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            sql_redacted.push_str("'?'");
        } else {
            sql_redacted.push(chars[i]);
            i += 1;
        }
    }
    s = sql_redacted;

    // 2. Scrub token-like words and email addresses
    let tokens: Vec<String> = s
        .split_whitespace()
        .map(|tok| {
            let trimmed = tok.trim_matches(|c: char| matches!(c, ',' | ';' | ')' | '(' | '"'));
            if trimmed.starts_with("sk-")
                || trimmed.starts_with("ghp_")
                || trimmed.starts_with("github_pat_")
                || trimmed.starts_with("eyJ")
            {
                "[REDACTED_TOKEN]".to_string()
            } else if let Some((_, domain)) = trimmed.split_once('@') {
                if domain.contains('.') && !trimmed.contains("://") {
                    format!("***@{domain}")
                } else {
                    tok.to_string()
                }
            } else {
                tok.to_string()
            }
        })
        .collect();
    tokens.join(" ")
}

pub struct InMemoryAuditSink {
    records: Mutex<Vec<AuditRecordInput>>,
    fail_writes: AtomicBool,
    key_ref: String,
    key_material: [u8; 32],
}

impl Default for InMemoryAuditSink {
    fn default() -> Self {
        Self::new()
    }
}

impl InMemoryAuditSink {
    pub fn new() -> Self {
        let key_material = generate_audit_key().unwrap_or([0xA5; 32]);
        Self {
            records: Mutex::new(Vec::new()),
            fail_writes: AtomicBool::new(false),
            key_ref: "keyring://audit/in-memory-session".into(),
            key_material,
        }
    }

    pub fn key_material(&self) -> &[u8] {
        &self.key_material
    }

    pub fn set_fail_writes(&self, fail: bool) {
        self.fail_writes.store(fail, Ordering::SeqCst);
    }

    pub fn records(&self) -> Vec<AuditRecordInput> {
        self.records.lock().unwrap().clone()
    }
}

impl AuditSink for InMemoryAuditSink {
    fn seal_payload(&self, plaintext: &[u8]) -> Result<EncryptedPayload, AuditError> {
        seal_audit_payload(plaintext, &self.key_ref, &self.key_material)
    }

    fn append(&self, record: AuditRecordInput) -> Result<(), AuditError> {
        if self.fail_writes.load(Ordering::SeqCst) {
            return Err(AuditError::WriteFailed(
                "audit sink unavailable (fail-closed)".into(),
            ));
        }
        self.records.lock().unwrap().push(record);
        Ok(())
    }

    fn update_status(
        &self,
        audit_id: &str,
        status: AuditStatus,
        after: Option<EncryptedPayload>,
    ) -> Result<(), AuditError> {
        if self.fail_writes.load(Ordering::SeqCst) {
            return Err(AuditError::WriteFailed(
                "audit sink unavailable (fail-closed)".into(),
            ));
        }
        let mut guard = self.records.lock().unwrap();
        if let Some(rec) = guard.iter_mut().find(|r| r.audit_id == audit_id) {
            rec.status = status;
            if after.is_some() {
                rec.after = after;
            }
        }
        Ok(())
    }

    fn flush(&self) -> Result<(), AuditError> {
        if self.fail_writes.load(Ordering::SeqCst) {
            return Err(AuditError::WriteFailed("audit flush failed".into()));
        }
        Ok(())
    }
}
