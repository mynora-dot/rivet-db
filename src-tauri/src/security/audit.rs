use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::security::sql_guard::QualifiedName;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use thiserror::Error;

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
    fn append(&self, record: AuditRecordInput) -> Result<(), AuditError>;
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

/// Seals a before/after audit payload using key material from Keyring so raw PII/business values
/// never sit in plaintext inside `rivet_meta.db`.
pub fn seal_audit_payload(
    plaintext: &[u8],
    key_ref: impl Into<String>,
    key_material: &[u8],
) -> Result<EncryptedPayload, AuditError> {
    if key_material.is_empty() {
        return Err(AuditError::WriteFailed(
            "audit encryption key material must not be empty".into(),
        ));
    }
    let keystream = derive_keystream(key_material, plaintext.len());
    let mut ciphertext = Vec::with_capacity(plaintext.len() + 8);
    // Prefix magic version tag + XOR stream
    ciphertext.extend_from_slice(b"RVAE0001");
    for (p, k) in plaintext.iter().zip(keystream.iter()) {
        ciphertext.push(p ^ k);
    }
    Ok(EncryptedPayload {
        key_ref: key_ref.into(),
        ciphertext,
    })
}

pub fn open_audit_payload(
    payload: &EncryptedPayload,
    key_material: &[u8],
) -> Result<Vec<u8>, AuditError> {
    if key_material.is_empty()
        || payload.ciphertext.len() < 8
        || &payload.ciphertext[..8] != b"RVAE0001"
    {
        return Err(AuditError::WriteFailed(
            "invalid encrypted audit payload header or key".into(),
        ));
    }
    let body = &payload.ciphertext[8..];
    let keystream = derive_keystream(key_material, body.len());
    Ok(body
        .iter()
        .zip(keystream.iter())
        .map(|(c, k)| c ^ k)
        .collect())
}

fn derive_keystream(key: &[u8], len: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(len);
    let mut state: u64 = 0xcbf2_9ce4_8422_2325;
    let prime: u64 = 0x0000_0100_0000_01b3;
    for &b in key {
        state ^= u64::from(b);
        state = state.wrapping_mul(prime);
    }
    while out.len() < len {
        state ^= state >> 12;
        state ^= state << 25;
        state ^= state >> 27;
        let block = state.wrapping_mul(0x2545_f491_4f6c_dd1d).to_le_bytes();
        let take = (len - out.len()).min(8);
        out.extend_from_slice(&block[..take]);
    }
    out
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

#[derive(Default)]
pub struct InMemoryAuditSink {
    records: Mutex<Vec<AuditRecordInput>>,
    fail_writes: AtomicBool,
}

impl InMemoryAuditSink {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_fail_writes(&self, fail: bool) {
        self.fail_writes.store(fail, Ordering::SeqCst);
    }

    pub fn records(&self) -> Vec<AuditRecordInput> {
        self.records.lock().unwrap().clone()
    }
}

impl AuditSink for InMemoryAuditSink {
    fn append(&self, record: AuditRecordInput) -> Result<(), AuditError> {
        if self.fail_writes.load(Ordering::SeqCst) {
            return Err(AuditError::WriteFailed(
                "audit sink unavailable (fail-closed)".into(),
            ));
        }
        self.records.lock().unwrap().push(record);
        Ok(())
    }

    fn flush(&self) -> Result<(), AuditError> {
        if self.fail_writes.load(Ordering::SeqCst) {
            return Err(AuditError::WriteFailed("audit flush failed".into()));
        }
        Ok(())
    }
}
