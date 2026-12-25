use crate::security::audit::{
    generate_audit_key, seal_audit_payload, AuditAction, AuditError, AuditRecordInput, AuditSink,
    AuditStatus, EncryptedPayload,
};
use crate::security::keyring::{
    CredentialError, CredentialKind, CredentialRef, CredentialStore, SecretBytes,
};
use crate::storage::migrations::migrate_meta_db;
use chrono::{Duration as ChronoDuration, Utc};
use rusqlite::{params, Connection};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use uuid::Uuid;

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
    retention_days: i64,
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
            retention_days: retention_days.max(1),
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
            retention_days: retention_days.max(1),
            key_ref,
            key_material,
            fail_closed_simulation: AtomicBool::new(false),
        })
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
        let expires_at = (now + ChronoDuration::days(self.retention_days)).to_rfc3339();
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
