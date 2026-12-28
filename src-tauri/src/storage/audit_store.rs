use crate::security::audit::{
    generate_audit_key, open_audit_payload, redact_log_message, seal_audit_payload, AuditAction,
    AuditError, AuditRecordInput, AuditSink, AuditStatus, EncryptedPayload,
};
use crate::security::keyring::{
    CredentialError, CredentialKind, CredentialRef, CredentialStore, SecretBytes,
};
use crate::storage::migrations::migrate_meta_db;
use chrono::{Duration as ChronoDuration, Utc};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Mutex;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditRecordRow {
    pub id: String,
    pub conn_id: Option<String>,
    pub generation: u64,
    pub owner_id_hash: String,
    pub action: String,
    pub request_hash: String,
    pub target_object: Option<String>,
    pub metadata_json: String,
    pub encryption_key_ref: Option<String>,
    pub has_before_payload: bool,
    pub has_after_payload: bool,
    pub status: String,
    pub created_at: String,
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditListFilter {
    #[serde(default)]
    pub conn_id: Option<String>,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditListPage {
    pub records: Vec<AuditRecordRow>,
    pub total_count: usize,
    pub key_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditRecordDetail {
    pub record: AuditRecordRow,
    pub integrity_verified: bool,
    pub verification_error: Option<String>,
    pub before_preview: Option<String>,
    pub after_preview: Option<String>,
}

pub const AUDIT_MASTER_KEY_REF: &str = "keyring://audit-key/v1";

fn audit_action_str(action: AuditAction) -> &'static str {
    match action {
        AuditAction::Query => "query",
        AuditAction::GridCommit => "grid_commit",
        AuditAction::Import => "import",
        AuditAction::Export => "export",
        AuditAction::Ddl => "ddl",
        AuditAction::Unlock => "unlock",
    }
}

pub type AuditCiphertexts = (Option<Vec<u8>>, Option<Vec<u8>>, Option<String>);

/// Persistent SQLite `AuditSink` backed by `rivet_meta.db::audit_records`.
/// Stores ONLY ChaCha20-Poly1305 AEAD before/after ciphertexts + `encryption_key_ref`
/// + hashed owner/request IDs. Tracks `pending -> committed | failed` transitions.
pub struct SqliteAuditStore {
    db_path: PathBuf,
    conn: Mutex<Connection>,
    retention_days: AtomicI64,
    key_ref: String,
    key_material: Vec<u8>,
    fail_closed_simulation: AtomicBool,
}

impl SqliteAuditStore {
    /// Opens an ephemeral-key audit store for isolated unit tests.
    /// Production desktop startup MUST use `open_with_credential_store` so the master key
    /// is persisted in OS Keyring and historical ciphertexts remain decryptable across restarts.
    pub fn open(db_path: impl AsRef<Path>, retention_days: i64) -> Result<Self, AuditError> {
        let key = generate_audit_key()?;
        Self::open_with_key(
            db_path,
            retention_days,
            format!("keyring://audit-key/ephemeral-{}", Uuid::new_v4()),
            key.to_vec(),
        )
    }

    /// Production constructor: loads the persistent versioned master key (`keyring://audit-key/v1`)
    /// from OS Keyring (`CredentialStore`).
    /// - If missing AND the audit table has 0 encrypted records: generates a fresh 256-bit key
    ///   and persists it into `CredentialStore` before opening.
    /// - If missing AND historical encrypted records already exist: FAILS CLOSED rather than
    ///   silently generating an incompatible key that orphans historical audit records.
    pub fn open_with_credential_store(
        db_path: impl AsRef<Path>,
        retention_days: i64,
        credentials: &dyn CredentialStore,
    ) -> Result<Self, AuditError> {
        let path = db_path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| AuditError::WriteFailed(e.to_string()))?;
            }
        }
        let mut conn =
            Connection::open(&path).map_err(|e| AuditError::WriteFailed(e.to_string()))?;
        migrate_meta_db(&mut conn).map_err(|e| AuditError::WriteFailed(e.to_string()))?;

        let key_ref = CredentialRef(AUDIT_MASTER_KEY_REF.to_string());
        let key_material = match credentials.get(CredentialKind::AuditMasterKey, &key_ref) {
            Ok(secret) => secret.as_bytes().to_vec(),
            Err(CredentialError::NotFound(_)) => {
                let encrypted_count: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM audit_records WHERE before_ciphertext IS NOT NULL OR after_ciphertext IS NOT NULL",
                        [],
                        |r| r.get(0),
                    )
                    .map_err(|e| AuditError::WriteFailed(e.to_string()))?;
                if encrypted_count > 0 {
                    return Err(AuditError::WriteFailed(format!(
                        "audit master key '{}' is missing from OS Keyring while {} encrypted audit records exist; key recovery required",
                        AUDIT_MASTER_KEY_REF, encrypted_count
                    )));
                }
                let fresh_key = generate_audit_key()?;
                credentials
                    .put(
                        CredentialKind::AuditMasterKey,
                        &key_ref,
                        SecretBytes::new(fresh_key.to_vec()),
                    )
                    .map_err(|e| AuditError::WriteFailed(e.to_string()))?;
                fresh_key.to_vec()
            }
            Err(err) => return Err(AuditError::WriteFailed(err.to_string())),
        };

        Ok(Self {
            db_path: path,
            conn: Mutex::new(conn),
            retention_days: AtomicI64::new(retention_days.max(1)),
            key_ref: AUDIT_MASTER_KEY_REF.to_string(),
            key_material,
            fail_closed_simulation: AtomicBool::new(false),
        })
    }

    pub fn key_ref(&self) -> &str {
        &self.key_ref
    }

    pub fn open_with_key(
        db_path: impl AsRef<Path>,
        retention_days: i64,
        key_ref: String,
        key_material: Vec<u8>,
    ) -> Result<Self, AuditError> {
        if key_material.is_empty() {
            return Err(AuditError::WriteFailed(
                "audit store key_material must not be empty".into(),
            ));
        }
        let path = db_path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| AuditError::WriteFailed(e.to_string()))?;
            }
        }
        let mut conn =
            Connection::open(&path).map_err(|e| AuditError::WriteFailed(e.to_string()))?;
        migrate_meta_db(&mut conn).map_err(|e| AuditError::WriteFailed(e.to_string()))?;
        Ok(Self {
            db_path: path,
            conn: Mutex::new(conn),
            retention_days: AtomicI64::new(retention_days.max(1)),
            key_ref,
            key_material,
            fail_closed_simulation: AtomicBool::new(false),
        })
    }

    pub fn retention_days(&self) -> i64 {
        self.retention_days.load(Ordering::Relaxed).max(1)
    }

    pub fn set_retention_days(&self, days: i64) {
        self.retention_days
            .store(days.clamp(1, 3650), Ordering::Relaxed);
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn key_material(&self) -> &[u8] {
        &self.key_material
    }

    pub fn set_fail_closed(&self, fail: bool) {
        self.fail_closed_simulation.store(fail, Ordering::SeqCst);
    }

    pub fn count_records(&self) -> Result<i64, AuditError> {
        let conn = self.conn.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM audit_records", [], |r| r.get(0))
            .map_err(|e| AuditError::WriteFailed(e.to_string()))
    }

    pub fn record_status(&self, audit_id: &str) -> Result<Option<String>, AuditError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT status FROM audit_records WHERE id = ?1")
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?;
        let mut rows = stmt
            .query(params![audit_id])
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?;
        if let Some(row) = rows
            .next()
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?
        {
            Ok(Some(
                row.get(0)
                    .map_err(|e| AuditError::WriteFailed(e.to_string()))?,
            ))
        } else {
            Ok(None)
        }
    }

    pub fn read_ciphertexts(&self, audit_id: &str) -> Result<Option<AuditCiphertexts>, AuditError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT before_ciphertext, after_ciphertext, encryption_key_ref FROM audit_records WHERE id = ?1",
            )
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?;
        let mut rows = stmt
            .query(params![audit_id])
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?;
        if let Some(row) = rows
            .next()
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?
        {
            Ok(Some((
                row.get(0)
                    .map_err(|e| AuditError::WriteFailed(e.to_string()))?,
                row.get(1)
                    .map_err(|e| AuditError::WriteFailed(e.to_string()))?,
                row.get(2)
                    .map_err(|e| AuditError::WriteFailed(e.to_string()))?,
            )))
        } else {
            Ok(None)
        }
    }

    /// Queries audit records with optional connection/action/status/search filters.
    /// Never exposes raw AEAD key material or unverified plaintext.
    pub fn list_records(&self, filter: &AuditListFilter) -> Result<AuditListPage, AuditError> {
        let limit = filter.limit.unwrap_or(100).clamp(1, 500) as i64;
        let offset = filter.offset.unwrap_or(0) as i64;
        let conn_filter = filter
            .conn_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let action_filter = filter
            .action
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let status_filter = filter
            .status
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let search_like = filter
            .search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| format!("%{}%", s.to_ascii_lowercase()));

        let conn = self.conn.lock().unwrap();
        let total_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM audit_records
                 WHERE (?1 IS NULL OR connection_id = ?1)
                   AND (?2 IS NULL OR action = ?2)
                   AND (?3 IS NULL OR status = ?3)
                   AND (?4 IS NULL OR lower(COALESCE(target_object, '')) LIKE ?4
                        OR lower(metadata_json) LIKE ?4
                        OR lower(id) LIKE ?4
                        OR lower(action) LIKE ?4)",
                params![conn_filter, action_filter, status_filter, search_like],
                |r| r.get(0),
            )
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?;

        let mut stmt = conn
            .prepare(
                "SELECT id, connection_id, generation, owner_id_hash, action, request_hash,
                        target_object, metadata_json, encryption_key_ref,
                        before_ciphertext IS NOT NULL, after_ciphertext IS NOT NULL,
                        status, created_at, expires_at
                 FROM audit_records
                 WHERE (?1 IS NULL OR connection_id = ?1)
                   AND (?2 IS NULL OR action = ?2)
                   AND (?3 IS NULL OR status = ?3)
                   AND (?4 IS NULL OR lower(COALESCE(target_object, '')) LIKE ?4
                        OR lower(metadata_json) LIKE ?4
                        OR lower(id) LIKE ?4
                        OR lower(action) LIKE ?4)
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT ?5 OFFSET ?6",
            )
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?;

        let rows = stmt
            .query_map(
                params![
                    conn_filter,
                    action_filter,
                    status_filter,
                    search_like,
                    limit,
                    offset
                ],
                |r| {
                    Ok(AuditRecordRow {
                        id: r.get(0)?,
                        conn_id: r.get(1)?,
                        generation: r.get::<_, i64>(2)? as u64,
                        owner_id_hash: r.get(3)?,
                        action: r.get(4)?,
                        request_hash: r.get(5)?,
                        target_object: r.get(6)?,
                        metadata_json: r.get(7)?,
                        encryption_key_ref: r.get(8)?,
                        has_before_payload: r.get::<_, i64>(9)? != 0,
                        has_after_payload: r.get::<_, i64>(10)? != 0,
                        status: r.get(11)?,
                        created_at: r.get(12)?,
                        expires_at: r.get(13)?,
                    })
                },
            )
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?;

        let mut records = Vec::new();
        for row in rows {
            records.push(row.map_err(|e| AuditError::WriteFailed(e.to_string()))?);
        }

        Ok(AuditListPage {
            records,
            total_count: total_count.max(0) as usize,
            key_ref: self.key_ref.clone(),
        })
    }

    /// Inspects a single audit record and cryptographically verifies its ChaCha20-Poly1305 AEAD
    /// tag & `encryption_key_ref` AAD. Any decrypted payload preview is passed through
    /// `redact_log_message` so raw secrets/tokens/emails never leak into the UI.
    pub fn inspect_record(&self, audit_id: &str) -> Result<Option<AuditRecordDetail>, AuditError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT id, connection_id, generation, owner_id_hash, action, request_hash,
                        target_object, metadata_json, encryption_key_ref,
                        before_ciphertext, after_ciphertext, status, created_at, expires_at
                 FROM audit_records WHERE id = ?1",
            )
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?;
        let mut rows = stmt
            .query(params![audit_id])
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?;
        let Some(r) = rows
            .next()
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?
        else {
            return Ok(None);
        };

        let before_ct: Option<Vec<u8>> = r
            .get(9)
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?;
        let after_ct: Option<Vec<u8>> = r
            .get(10)
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?;
        let key_ref: Option<String> = r
            .get(8)
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?;

        let record = AuditRecordRow {
            id: r
                .get(0)
                .map_err(|e| AuditError::WriteFailed(e.to_string()))?,
            conn_id: r
                .get(1)
                .map_err(|e| AuditError::WriteFailed(e.to_string()))?,
            generation: r
                .get::<_, i64>(2)
                .map_err(|e| AuditError::WriteFailed(e.to_string()))?
                as u64,
            owner_id_hash: r
                .get(3)
                .map_err(|e| AuditError::WriteFailed(e.to_string()))?,
            action: r
                .get(4)
                .map_err(|e| AuditError::WriteFailed(e.to_string()))?,
            request_hash: r
                .get(5)
                .map_err(|e| AuditError::WriteFailed(e.to_string()))?,
            target_object: r
                .get(6)
                .map_err(|e| AuditError::WriteFailed(e.to_string()))?,
            metadata_json: r
                .get(7)
                .map_err(|e| AuditError::WriteFailed(e.to_string()))?,
            encryption_key_ref: key_ref.clone(),
            has_before_payload: before_ct.is_some(),
            has_after_payload: after_ct.is_some(),
            status: r
                .get(11)
                .map_err(|e| AuditError::WriteFailed(e.to_string()))?,
            created_at: r
                .get(12)
                .map_err(|e| AuditError::WriteFailed(e.to_string()))?,
            expires_at: r
                .get(13)
                .map_err(|e| AuditError::WriteFailed(e.to_string()))?,
        };

        let aad_ref = key_ref.unwrap_or_else(|| self.key_ref.clone());
        let mut integrity_verified = true;
        let mut verification_error: Option<String> = None;

        let decrypt_redacted = |ct_opt: Option<Vec<u8>>,
                                verified: &mut bool,
                                err_slot: &mut Option<String>|
         -> Option<String> {
            let ct = ct_opt?;
            let payload = EncryptedPayload {
                key_ref: aad_ref.clone(),
                ciphertext: ct,
            };
            match open_audit_payload(&payload, &self.key_material) {
                Ok(plain) => {
                    let raw = String::from_utf8_lossy(&plain);
                    let preview = if raw.len() > 8_192 {
                        format!("{}...(truncated)", &raw[..8_192])
                    } else {
                        raw.into_owned()
                    };
                    // If the decrypted payload is JSON, recursively mask secret/token/PII fields
                    // first before applying SQL/log redaction so compact JSON never leaks tokens.
                    let json_safe = if preview.trim_start().starts_with('{')
                        || preview.trim_start().starts_with('[')
                    {
                        crate::security::masking::mask_json_string(&preview)
                    } else {
                        preview
                    };
                    Some(redact_log_message(&json_safe))
                }
                Err(e) => {
                    *verified = false;
                    if err_slot.is_none() {
                        *err_slot = Some(e.to_string());
                    }
                    None
                }
            }
        };

        let before_preview =
            decrypt_redacted(before_ct, &mut integrity_verified, &mut verification_error);
        let after_preview =
            decrypt_redacted(after_ct, &mut integrity_verified, &mut verification_error);

        Ok(Some(AuditRecordDetail {
            record,
            integrity_verified,
            verification_error,
            before_preview,
            after_preview,
        }))
    }
}

impl AuditSink for SqliteAuditStore {
    fn seal_payload(&self, plaintext: &[u8]) -> Result<EncryptedPayload, AuditError> {
        seal_audit_payload(plaintext, &self.key_ref, &self.key_material)
    }

    fn append(&self, record: AuditRecordInput) -> Result<(), AuditError> {
        if self.fail_closed_simulation.load(Ordering::SeqCst) {
            return Err(AuditError::WriteFailed(
                "audit store unavailable (fail-closed)".into(),
            ));
        }

        let now = Utc::now();
        let retention = self.retention_days.load(Ordering::Relaxed).max(1);
        let expires_at = (now + ChronoDuration::days(retention)).to_rfc3339();
        let target_str = record.target.as_ref().map(|t| match &t.schema {
            Some(s) => format!("{s}.{}", t.name),
            None => t.name.clone(),
        });
        let key_ref = record
            .before
            .as_ref()
            .or(record.after.as_ref())
            .map(|p| p.key_ref.clone());
        let before_bytes = record.before.as_ref().map(|p| p.ciphertext.as_slice());
        let after_bytes = record.after.as_ref().map(|p| p.ciphertext.as_slice());
        let metadata_json = serde_json::to_string(&record.metadata)
            .map_err(|e| AuditError::WriteFailed(e.to_string()))?;

        let conn = self.conn.lock().unwrap();
        // Relational connections exist in `connections(id)`; non-relational sessions (e.g. Redis)
        // store NULL in `connection_id` to satisfy the FK while preserving full session identity in
        // `target_object` and `metadata_json`.
        let fk_conn_id: Option<&str> = conn
            .query_row(
                "SELECT 1 FROM connections WHERE id = ?1",
                params![record.conn_id.as_str()],
                |_| Ok(()),
            )
            .ok()
            .map(|_| record.conn_id.as_str());
        conn.execute(
            "INSERT INTO audit_records (
                id, connection_id, generation, owner_id_hash, action, request_hash,
                target_object, before_ciphertext, after_ciphertext, metadata_json,
                encryption_key_ref, status, created_at, expires_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                record.audit_id,
                fk_conn_id,
                record.generation as i64,
                record.owner_id_hash,
                audit_action_str(record.action),
                record.request_hash,
                target_str,
                before_bytes,
                after_bytes,
                metadata_json,
                key_ref,
                record.status.as_db_str(),
                now.to_rfc3339(),
                expires_at,
            ],
        )
        .map_err(|e| AuditError::WriteFailed(e.to_string()))?;

        Ok(())
    }

    fn update_status(
        &self,
        audit_id: &str,
        status: AuditStatus,
        after: Option<EncryptedPayload>,
    ) -> Result<(), AuditError> {
        if self.fail_closed_simulation.load(Ordering::SeqCst) {
            return Err(AuditError::WriteFailed(
                "audit store unavailable (fail-closed)".into(),
            ));
        }
        let after_bytes = after.as_ref().map(|p| p.ciphertext.as_slice());
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE audit_records
             SET status = ?1,
                 after_ciphertext = COALESCE(?2, after_ciphertext)
             WHERE id = ?3",
            params![status.as_db_str(), after_bytes, audit_id],
        )
        .map_err(|e| AuditError::WriteFailed(e.to_string()))?;
        Ok(())
    }

    fn flush(&self) -> Result<(), AuditError> {
        if self.fail_closed_simulation.load(Ordering::SeqCst) {
            return Err(AuditError::WriteFailed("audit store flush failed".into()));
        }
        let conn = self.conn.lock().unwrap();
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);");
        Ok(())
    }
}
