use crate::security::audit::{AuditAction, AuditError, AuditRecordInput, AuditSink};
use crate::storage::migrations::migrate_meta_db;
use chrono::{Duration as ChronoDuration, Utc};
use rusqlite::{params, Connection};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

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

/// Persistent SQLite `AuditSink` backed by `rivet_meta.db::audit_records`.
/// Stores ONLY encrypted before/after ciphertexts + `encryption_key_ref` + hashed owner/request IDs.
/// Explicitly tracks `status` (`committed` / `failed`) and does NOT claim 2PC atomicity with remote DBs.
pub struct SqliteAuditStore {
    db_path: PathBuf,
    conn: Mutex<Connection>,
    retention_days: i64,
    fail_closed_simulation: AtomicBool,
}

impl SqliteAuditStore {
    pub fn open(db_path: impl AsRef<Path>, retention_days: i64) -> Result<Self, AuditError> {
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
            fail_closed_simulation: AtomicBool::new(false),
        })
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn set_fail_closed(&self, fail: bool) {
        self.fail_closed_simulation.store(fail, Ordering::SeqCst);
    }

    pub fn count_records(&self) -> Result<i64, AuditError> {
        let conn = self.conn.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM audit_records", [], |r| r.get(0))
            .map_err(|e| AuditError::WriteFailed(e.to_string()))
    }
}

impl AuditSink for SqliteAuditStore {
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
        conn.execute(
            "INSERT INTO audit_records (
                id, connection_id, generation, owner_id_hash, action, request_hash,
                target_object, before_ciphertext, after_ciphertext, metadata_json,
                encryption_key_ref, status, created_at, expires_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'committed', ?12, ?13)",
            params![
                record.audit_id,
                record.conn_id,
                record.generation as i64,
                record.owner_id_hash,
                audit_action_str(record.action),
                record.request_hash,
                target_str,
                before_bytes,
                after_bytes,
                metadata_json,
                key_ref,
                now.to_rfc3339(),
                expires_at,
            ],
        )
        .map_err(|e| AuditError::WriteFailed(e.to_string()))?;

        Ok(())
    }

    fn flush(&self) -> Result<(), AuditError> {
        if self.fail_closed_simulation.load(Ordering::SeqCst) {
            return Err(AuditError::WriteFailed("audit store flush failed".into()));
        }
        Ok(())
    }
}
