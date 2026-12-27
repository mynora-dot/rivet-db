use crate::drivers::EngineKind;
use crate::storage::migrations::{migrate_meta_db, MetaSchemaVersion, StorageError};
use chrono::Utc;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Environment {
    Dev,
    Staging,
    Prod,
}

impl Environment {
    pub fn as_db_str(self) -> &'static str {
        match self {
            Self::Dev => "DEV",
            Self::Staging => "STAGING",
            Self::Prod => "PROD",
        }
    }

    pub fn from_db_str(s: &str) -> Result<Self, StorageError> {
        match s {
            "DEV" => Ok(Self::Dev),
            "STAGING" => Ok(Self::Staging),
            "PROD" => Ok(Self::Prod),
            other => Err(StorageError::NotFound(format!(
                "unknown environment '{other}'"
            ))),
        }
    }
}

fn engine_to_str(engine: EngineKind) -> &'static str {
    match engine {
        EngineKind::Sqlite => "sqlite",
        EngineKind::Mysql => "mysql",
        EngineKind::Postgres => "postgres",
    }
}

fn engine_from_str(s: &str) -> Result<EngineKind, StorageError> {
    match s {
        "sqlite" => Ok(EngineKind::Sqlite),
        "mysql" => Ok(EngineKind::Mysql),
        "postgres" => Ok(EngineKind::Postgres),
        other => Err(StorageError::NotFound(format!("unknown engine '{other}'"))),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionRecord {
    pub id: String,
    pub name: String,
    pub engine: EngineKind,
    pub environment: Environment,
    pub group_name: Option<String>,
    pub default_schema: Option<String>,
    pub favorite: bool,
    pub sort_order: i64,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database_name: String,
    pub username: Option<String>,
    /// Pointer to OS Keyring entry (`keyring://...`), never plaintext secret.
    pub credential_ref: Option<String>,
    pub tls_config_json: String,
    pub ssh_config_json: String,
    pub proxy_config_json: String,
    pub readonly_default: bool,
    pub conn_generation: u64,
    pub schema_hash: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub last_connected_at: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NewConnectionRecord {
    pub name: String,
    pub engine: EngineKind,
    pub environment: Environment,
    pub group_name: Option<String>,
    pub default_schema: Option<String>,
    pub favorite: bool,
    pub sort_order: i64,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database_name: String,
    pub username: Option<String>,
    pub credential_ref: Option<String>,
    pub tls_config_json: String,
    pub ssh_config_json: String,
    pub proxy_config_json: String,
    pub readonly_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedQueryRecord {
    pub id: String,
    pub connection_id: Option<String>,
    pub title: String,
    pub sql_text: String,
    pub folder: Option<String>,
    pub pinned: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone)]
pub struct NewQueryHistoryRecord<'a> {
    pub connection_id: Option<&'a str>,
    pub task_id: Option<&'a str>,
    pub generation: u64,
    pub statement_hash: &'a str,
    pub sql_redacted: Option<&'a str>,
    pub status: &'a str,
    pub duration_ms: Option<i64>,
    pub rows_returned: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryHistoryRecord {
    pub id: String,
    pub connection_id: Option<String>,
    pub task_id: Option<String>,
    pub generation: u64,
    pub statement_hash: String,
    pub sql_redacted: Option<String>,
    pub status: String,
    pub duration_ms: Option<i64>,
    pub rows_returned: Option<i64>,
    pub rows_affected: Option<i64>,
    pub error_code: Option<String>,
    pub created_at: String,
}

fn reject_plaintext_secrets(field: &str, value: &str) -> Result<(), StorageError> {
    let lower = value.to_ascii_lowercase();
    if lower.contains("-----begin ")
        || lower.contains("password=")
        || lower.contains("\"password\"")
        || lower.contains("\"apikey\"")
        || lower.contains("\"api_key\"")
        || lower.contains("\"passphrase\"")
        || lower.contains("\"privatekey\"")
        || lower.contains("postgres://")
        || lower.contains("postgresql://")
        || lower.contains("mysql://")
    {
        return Err(StorageError::SecretRejected(format!(
            "field '{field}' contains disallowed secret or raw URI content"
        )));
    }
    Ok(())
}

/// Validates that any `*Ref` field inside a JSON config object is either null/absent or uses `keyring://`.
fn validate_keyring_refs_in_json(field: &str, json_str: &str) -> Result<(), StorageError> {
    let trimmed = json_str.trim();
    if trimmed.is_empty() || trimmed == "{}" {
        return Ok(());
    }
    let val: serde_json::Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => return Ok(()),
    };
    if let Some(obj) = val.as_object() {
        for (k, v) in obj {
            let kl = k.to_ascii_lowercase();
            // `knownHostsRef` points to an SSH known_hosts file/entry, not a Keyring secret.
            if kl.ends_with("ref") && kl != "knownhostsref" {
                if let Some(s) = v.as_str() {
                    if !s.is_empty() && !s.starts_with("keyring://") {
                        return Err(StorageError::SecretRejected(format!(
                            "field '{field}.{k}' must use keyring:// scheme"
                        )));
                    }
                }
            }
        }
    }
    Ok(())
}

pub struct MetaStore {
    db_path: PathBuf,
    schema_version: MetaSchemaVersion,
    conn: Mutex<Connection>,
}

impl MetaStore {
    pub fn open(db_path: impl AsRef<Path>) -> Result<Self, StorageError> {
        let path = db_path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let mut conn = Connection::open(&path)?;
        let schema_version = migrate_meta_db(&mut conn)?;
        Ok(Self {
            db_path: path,
            schema_version,
            conn: Mutex::new(conn),
        })
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn schema_version(&self) -> MetaSchemaVersion {
        self.schema_version
    }

    pub fn insert_connection(
        &self,
        input: NewConnectionRecord,
    ) -> Result<ConnectionRecord, StorageError> {
        let id = Uuid::new_v4().to_string();
        self.insert_connection_with_id(&id, input)
    }

    /// Idempotently ensures a connection with a fixed ID (e.g. `sqlite-default`) exists
    /// in `rivet_meta.db::connections` so audit FK constraints never fail on built-in databases.
    pub fn ensure_connection_with_id(
        &self,
        id: &str,
        input: NewConnectionRecord,
    ) -> Result<ConnectionRecord, StorageError> {
        if let Ok(existing) = self.get_connection(id) {
            return Ok(existing);
        }
        self.insert_connection_with_id(id, input)
    }

    fn insert_connection_with_id(
        &self,
        id: &str,
        input: NewConnectionRecord,
    ) -> Result<ConnectionRecord, StorageError> {
        if let Some(ref cref) = input.credential_ref {
            if !cref.starts_with("keyring://") {
                return Err(StorageError::SecretRejected(
                    "credential_ref must use keyring:// scheme".into(),
                ));
            }
        }
        reject_plaintext_secrets("tls_config_json", &input.tls_config_json)?;
        reject_plaintext_secrets("ssh_config_json", &input.ssh_config_json)?;
        reject_plaintext_secrets("proxy_config_json", &input.proxy_config_json)?;
        validate_keyring_refs_in_json("tls_config_json", &input.tls_config_json)?;
        validate_keyring_refs_in_json("ssh_config_json", &input.ssh_config_json)?;
        validate_keyring_refs_in_json("proxy_config_json", &input.proxy_config_json)?;
        reject_plaintext_secrets("database_name", &input.database_name)?;
        if let Some(ref host) = input.host {
            reject_plaintext_secrets("host", host)?;
        }

        // Security invariant: PROD connections ALWAYS enforce readonly_default = true in meta DB
        let readonly_default = if input.environment == Environment::Prod {
            true
        } else {
            input.readonly_default
        };

        let id = id.to_string();
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO connections (
                id, name, engine, environment, group_name, default_schema, favorite, sort_order,
                host, port, database_name, username, credential_ref,
                tls_config_json, ssh_config_json, proxy_config_json,
                readonly_default, conn_generation, schema_hash, created_at, updated_at, last_connected_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, 1, NULL, ?18, ?18, NULL)",
            params![
                id,
                input.name,
                engine_to_str(input.engine),
                input.environment.as_db_str(),
                input.group_name,
                input.default_schema,
                if input.favorite { 1i64 } else { 0i64 },
                input.sort_order,
                input.host,
                input.port.map(i64::from),
                input.database_name,
                input.username,
                input.credential_ref,
                input.tls_config_json,
                input.ssh_config_json,
                input.proxy_config_json,
                if readonly_default { 1i64 } else { 0i64 },
                now,
            ],
        )?;

        Ok(ConnectionRecord {
            id,
            name: input.name,
            engine: input.engine,
            environment: input.environment,
            group_name: input.group_name,
            default_schema: input.default_schema,
            favorite: input.favorite,
            sort_order: input.sort_order,
            host: input.host,
            port: input.port,
            database_name: input.database_name,
            username: input.username,
            credential_ref: input.credential_ref,
            tls_config_json: input.tls_config_json,
            ssh_config_json: input.ssh_config_json,
            proxy_config_json: input.proxy_config_json,
            readonly_default,
            conn_generation: 1,
            schema_hash: None,
            created_at: now.clone(),
            updated_at: now,
            last_connected_at: None,
        })
    }

    pub fn list_connections(&self) -> Result<Vec<ConnectionRecord>, StorageError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, engine, environment, group_name, default_schema, favorite, sort_order,
                    host, port, database_name, username, credential_ref,
                    tls_config_json, ssh_config_json, proxy_config_json,
                    readonly_default, conn_generation, schema_hash, created_at, updated_at, last_connected_at
             FROM connections ORDER BY favorite DESC, sort_order ASC, environment ASC, name ASC",
        )?;
        let rows = stmt.query_map([], map_connection_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r??);
        }
        Ok(out)
    }

    pub fn get_connection(&self, id: &str) -> Result<ConnectionRecord, StorageError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, engine, environment, group_name, default_schema, favorite, sort_order,
                    host, port, database_name, username, credential_ref,
                    tls_config_json, ssh_config_json, proxy_config_json,
                    readonly_default, conn_generation, schema_hash, created_at, updated_at, last_connected_at
             FROM connections WHERE id = ?1",
        )?;
        let mut rows = stmt.query_map(params![id], map_connection_row)?;
        match rows.next() {
            Some(row) => row?,
            None => Err(StorageError::NotFound(format!("connection '{id}'"))),
        }
    }

    pub fn bump_connection_generation(&self, id: &str) -> Result<u64, StorageError> {
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        let updated = conn.execute(
            "UPDATE connections SET conn_generation = conn_generation + 1, updated_at = ?2 WHERE id = ?1",
            params![id, now],
        )?;
        if updated == 0 {
            return Err(StorageError::NotFound(format!("connection '{id}'")));
        }
        let gen: i64 = conn.query_row(
            "SELECT conn_generation FROM connections WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )?;
        Ok(gen as u64)
    }

    pub fn update_connection(
        &self,
        id: &str,
        input: NewConnectionRecord,
    ) -> Result<ConnectionRecord, StorageError> {
        if let Some(ref cref) = input.credential_ref {
            if !cref.starts_with("keyring://") {
                return Err(StorageError::SecretRejected(
                    "credential_ref must use keyring:// scheme".into(),
                ));
            }
        }
        reject_plaintext_secrets("tls_config_json", &input.tls_config_json)?;
        reject_plaintext_secrets("ssh_config_json", &input.ssh_config_json)?;
        reject_plaintext_secrets("proxy_config_json", &input.proxy_config_json)?;
        validate_keyring_refs_in_json("tls_config_json", &input.tls_config_json)?;
        validate_keyring_refs_in_json("ssh_config_json", &input.ssh_config_json)?;
        validate_keyring_refs_in_json("proxy_config_json", &input.proxy_config_json)?;
        reject_plaintext_secrets("database_name", &input.database_name)?;
        if let Some(ref host) = input.host {
            reject_plaintext_secrets("host", host)?;
        }

        // Security invariant: PROD connections ALWAYS enforce readonly_default = true in meta DB
        let readonly_default = if input.environment == Environment::Prod {
            true
        } else {
            input.readonly_default
        };

        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        let updated = conn.execute(
            "UPDATE connections
             SET name = ?2,
                 engine = ?3,
                 environment = ?4,
                 group_name = ?5,
                 default_schema = ?6,
                 favorite = ?7,
                 sort_order = ?8,
                 host = ?9,
                 port = ?10,
                 database_name = ?11,
                 username = ?12,
                 credential_ref = ?13,
                 tls_config_json = ?14,
                 ssh_config_json = ?15,
                 proxy_config_json = ?16,
                 readonly_default = ?17,
                 conn_generation = conn_generation + 1,
                 updated_at = ?18
             WHERE id = ?1",
            params![
                id,
                input.name,
                engine_to_str(input.engine),
                input.environment.as_db_str(),
                input.group_name,
                input.default_schema,
                if input.favorite { 1i64 } else { 0i64 },
                input.sort_order,
                input.host,
                input.port.map(i64::from),
                input.database_name,
                input.username,
                input.credential_ref,
                input.tls_config_json,
                input.ssh_config_json,
                input.proxy_config_json,
                if readonly_default { 1i64 } else { 0i64 },
                now,
            ],
        )?;
        if updated == 0 {
            return Err(StorageError::NotFound(format!("connection '{id}'")));
        }
        drop(conn);
        self.get_connection(id)
    }

    /// Updates ONLY non-security organization metadata (`group_name`, `favorite`, `sort_order`).
    /// Intentionally does NOT bump `conn_generation` or touch credentials/readonly flags.
    pub fn update_connection_metadata(
        &self,
        id: &str,
        group_name: Option<String>,
        favorite: bool,
        sort_order: Option<i64>,
    ) -> Result<ConnectionRecord, StorageError> {
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        let updated = match sort_order {
            Some(order) => conn.execute(
                "UPDATE connections SET group_name = ?2, favorite = ?3, sort_order = ?4, updated_at = ?5 WHERE id = ?1",
                params![id, group_name, if favorite { 1i64 } else { 0i64 }, order, now],
            )?,
            None => conn.execute(
                "UPDATE connections SET group_name = ?2, favorite = ?3, updated_at = ?4 WHERE id = ?1",
                params![id, group_name, if favorite { 1i64 } else { 0i64 }, now],
            )?,
        };
        if updated == 0 {
            return Err(StorageError::NotFound(format!("connection '{id}'")));
        }
        drop(conn);
        self.get_connection(id)
    }

    /// Persists explicit manual ordering (`sort_order = index`) atomically inside `BEGIN IMMEDIATE`.
    pub fn reorder_connections(&self, ordered_ids: &[String]) -> Result<(), StorageError> {
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let res = (|| -> Result<(), StorageError> {
            for (idx, cid) in ordered_ids.iter().enumerate() {
                conn.execute(
                    "UPDATE connections SET sort_order = ?2, updated_at = ?3 WHERE id = ?1",
                    params![cid, idx as i64, now],
                )?;
            }
            Ok(())
        })();
        match res {
            Ok(()) => {
                conn.execute_batch("COMMIT")?;
                Ok(())
            }
            Err(err) => {
                let _ = conn.execute_batch("ROLLBACK");
                Err(err)
            }
        }
    }

    /// Records the latest successful connection timestamp without bumping generation.
    pub fn touch_last_connected(&self, id: &str) -> Result<String, StorageError> {
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        let _ = conn.execute(
            "UPDATE connections SET last_connected_at = ?2, updated_at = ?2 WHERE id = ?1",
            params![id, now],
        )?;
        Ok(now)
    }

    pub fn delete_connection(&self, id: &str) -> Result<(), StorageError> {
        let conn = self.conn.lock().unwrap();
        let deleted = conn.execute("DELETE FROM connections WHERE id = ?1", params![id])?;
        if deleted == 0 {
            return Err(StorageError::NotFound(format!("connection '{id}'")));
        }
        Ok(())
    }

    pub fn insert_saved_query(
        &self,
        connection_id: Option<&str>,
        title: &str,
        sql_text: &str,
        folder: Option<&str>,
        pinned: bool,
    ) -> Result<SavedQueryRecord, StorageError> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO saved_queries (id, connection_id, title, sql_text, folder, pinned, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![
                id,
                connection_id,
                title,
                sql_text,
                folder,
                if pinned { 1i64 } else { 0i64 },
                now,
            ],
        )?;
        Ok(SavedQueryRecord {
            id,
            connection_id: connection_id.map(str::to_string),
            title: title.to_string(),
            sql_text: sql_text.to_string(),
            folder: folder.map(str::to_string),
            pinned,
            created_at: now.clone(),
            updated_at: now,
        })
    }

    /// Updates an existing saved query in-place (R5-03 & R6-04).
    /// - `folder: None` preserves existing folder; `Some(None)` clears folder to NULL;
    ///   `Some(Some(val))` moves the query to `val`.
    /// - `pinned: None` preserves existing pinned state; `Some(b)` explicitly sets/clears pinned.
    pub fn update_saved_query(
        &self,
        id: &str,
        connection_id: Option<&str>,
        title: &str,
        sql_text: &str,
        folder: Option<Option<&str>>,
        pinned: Option<bool>,
    ) -> Result<SavedQueryRecord, StorageError> {
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        let existing: SavedQueryRecord = conn
            .query_row(
                "SELECT id, connection_id, title, sql_text, folder, pinned, created_at, updated_at
                 FROM saved_queries WHERE id = ?1",
                params![id],
                map_saved_query_row,
            )
            .map_err(|_| StorageError::NotFound(format!("saved query '{id}'")))?;

        let next_folder: Option<&str> = match folder {
            Some(explicit) => explicit,
            None => existing.folder.as_deref(),
        };
        let next_pinned: bool = pinned.unwrap_or(existing.pinned);

        let updated = match connection_id {
            Some(cid) => conn.execute(
                "UPDATE saved_queries
                 SET title = ?2, sql_text = ?3, folder = ?4, pinned = ?5, updated_at = ?6
                 WHERE id = ?1 AND (connection_id = ?7 OR connection_id IS NULL)",
                params![
                    id,
                    title,
                    sql_text,
                    next_folder,
                    if next_pinned { 1i64 } else { 0i64 },
                    now,
                    cid,
                ],
            )?,
            None => conn.execute(
                "UPDATE saved_queries
                 SET title = ?2, sql_text = ?3, folder = ?4, pinned = ?5, updated_at = ?6
                 WHERE id = ?1",
                params![
                    id,
                    title,
                    sql_text,
                    next_folder,
                    if next_pinned { 1i64 } else { 0i64 },
                    now,
                ],
            )?,
        };
        if updated != 1 {
            return Err(StorageError::NotFound(format!("saved query '{id}'")));
        }
        let rec = conn.query_row(
            "SELECT id, connection_id, title, sql_text, folder, pinned, created_at, updated_at
             FROM saved_queries WHERE id = ?1",
            params![id],
            map_saved_query_row,
        )?;
        Ok(rec)
    }

    pub fn list_saved_queries(
        &self,
        connection_id: Option<&str>,
    ) -> Result<Vec<SavedQueryRecord>, StorageError> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(cid) = connection_id {
            let mut stmt = conn.prepare(
                "SELECT id, connection_id, title, sql_text, folder, pinned, created_at, updated_at
                 FROM saved_queries WHERE connection_id = ?1 ORDER BY updated_at DESC",
            )?;
            let rows = stmt.query_map(params![cid], map_saved_query_row)?;
            for r in rows {
                out.push(r?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, connection_id, title, sql_text, folder, pinned, created_at, updated_at
                 FROM saved_queries ORDER BY updated_at DESC",
            )?;
            let rows = stmt.query_map([], map_saved_query_row)?;
            for r in rows {
                out.push(r?);
            }
        }
        Ok(out)
    }

    pub fn delete_saved_query(&self, id: &str) -> Result<(), StorageError> {
        let conn = self.conn.lock().unwrap();
        let deleted = conn.execute("DELETE FROM saved_queries WHERE id = ?1", params![id])?;
        if deleted == 0 {
            return Err(StorageError::NotFound(format!("saved_query '{id}'")));
        }
        Ok(())
    }

    /// Loads persisted ER diagram node coordinates strictly keyed by `(connection_id, schema_hash)`.
    /// When `schema_hash` changes, returns `Ok(None)` so stale layouts are NEVER silently reused.
    pub fn get_er_layout(
        &self,
        connection_id: &str,
        schema_hash: &str,
    ) -> Result<Option<String>, StorageError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT layout_json FROM er_layouts WHERE connection_id = ?1 AND schema_hash = ?2",
        )?;
        let mut rows = stmt.query(params![connection_id, schema_hash])?;
        if let Some(row) = rows.next()? {
            Ok(Some(row.get(0)?))
        } else {
            Ok(None)
        }
    }

    /// Persists ER diagram node layout JSON strictly keyed by `(connection_id, schema_hash)`.
    pub fn save_er_layout(
        &self,
        connection_id: &str,
        schema_hash: &str,
        layout_json: &str,
    ) -> Result<(), StorageError> {
        if layout_json.len() > 256 * 1024 {
            return Err(StorageError::SecretRejected(
                "er layout_json exceeds 256 KiB limit".into(),
            ));
        }
        reject_plaintext_secrets("layout_json", layout_json)?;
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO er_layouts (connection_id, schema_hash, layout_json, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?4)
             ON CONFLICT(connection_id, schema_hash)
             DO UPDATE SET layout_json = excluded.layout_json, updated_at = excluded.updated_at",
            params![connection_id, schema_hash, layout_json, now],
        )?;
        Ok(())
    }

    pub fn insert_query_history(
        &self,
        input: NewQueryHistoryRecord<'_>,
    ) -> Result<QueryHistoryRecord, StorageError> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO query_history (
                id, connection_id, task_id, generation, statement_hash, sql_redacted,
                status, duration_ms, rows_returned, rows_affected, error_code, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, NULL, ?10)",
            params![
                id,
                input.connection_id,
                input.task_id,
                input.generation as i64,
                input.statement_hash,
                input.sql_redacted,
                input.status,
                input.duration_ms,
                input.rows_returned,
                now,
            ],
        )?;
        Ok(QueryHistoryRecord {
            id,
            connection_id: input.connection_id.map(str::to_string),
            task_id: input.task_id.map(str::to_string),
            generation: input.generation,
            statement_hash: input.statement_hash.to_string(),
            sql_redacted: input.sql_redacted.map(str::to_string),
            status: input.status.to_string(),
            duration_ms: input.duration_ms,
            rows_returned: input.rows_returned,
            rows_affected: None,
            error_code: None,
            created_at: now,
        })
    }

    pub fn list_query_history(
        &self,
        limit: usize,
    ) -> Result<Vec<QueryHistoryRecord>, StorageError> {
        self.list_query_history_for_conn(None, limit)
    }

    pub fn list_query_history_for_conn(
        &self,
        connection_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<QueryHistoryRecord>, StorageError> {
        let clamped = limit.clamp(1, 500) as i64;
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(cid) = connection_id {
            let mut stmt = conn.prepare(
                "SELECT id, connection_id, task_id, generation, statement_hash, sql_redacted,
                        status, duration_ms, rows_returned, rows_affected, error_code, created_at
                 FROM query_history WHERE connection_id = ?1 ORDER BY created_at DESC LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![cid, clamped], |r| {
                Ok(QueryHistoryRecord {
                    id: r.get(0)?,
                    connection_id: r.get(1)?,
                    task_id: r.get(2)?,
                    generation: r.get::<_, i64>(3)? as u64,
                    statement_hash: r.get(4)?,
                    sql_redacted: r.get(5)?,
                    status: r.get(6)?,
                    duration_ms: r.get(7)?,
                    rows_returned: r.get(8)?,
                    rows_affected: r.get(9)?,
                    error_code: r.get(10)?,
                    created_at: r.get(11)?,
                })
            })?;
            for r in rows {
                out.push(r?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, connection_id, task_id, generation, statement_hash, sql_redacted,
                        status, duration_ms, rows_returned, rows_affected, error_code, created_at
                 FROM query_history ORDER BY created_at DESC LIMIT ?1",
            )?;
            let rows = stmt.query_map(params![clamped], |r| {
                Ok(QueryHistoryRecord {
                    id: r.get(0)?,
                    connection_id: r.get(1)?,
                    task_id: r.get(2)?,
                    generation: r.get::<_, i64>(3)? as u64,
                    statement_hash: r.get(4)?,
                    sql_redacted: r.get(5)?,
                    status: r.get(6)?,
                    duration_ms: r.get(7)?,
                    rows_returned: r.get(8)?,
                    rows_affected: r.get(9)?,
                    error_code: r.get(10)?,
                    created_at: r.get(11)?,
                })
            })?;
            for r in rows {
                out.push(r?);
            }
        }
        Ok(out)
    }

    pub fn list_pii_rules(
        &self,
        connection_id: Option<&str>,
    ) -> Result<Vec<PiiRuleRecord>, StorageError> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(cid) = connection_id {
            let mut stmt = conn.prepare(
                "SELECT id, connection_id, table_name, column_name, pii_class, mask_strategy,
                        enabled, created_at, updated_at
                 FROM pii_rules
                 WHERE connection_id = ?1 OR connection_id IS NULL
                 ORDER BY connection_id IS NULL ASC, table_name ASC, column_name ASC",
            )?;
            let rows = stmt.query_map(params![cid], map_pii_rule_row)?;
            for r in rows {
                out.push(r?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, connection_id, table_name, column_name, pii_class, mask_strategy,
                        enabled, created_at, updated_at
                 FROM pii_rules
                 ORDER BY COALESCE(connection_id, '') ASC, table_name ASC, column_name ASC",
            )?;
            let rows = stmt.query_map([], map_pii_rule_row)?;
            for r in rows {
                out.push(r?);
            }
        }
        Ok(out)
    }

    pub fn upsert_pii_rule(
        &self,
        connection_id: Option<&str>,
        table_name: &str,
        column_name: &str,
        pii_class: &str,
        mask_strategy: &str,
        enabled: bool,
    ) -> Result<PiiRuleRecord, StorageError> {
        let now = Utc::now().to_rfc3339();
        let id = Uuid::new_v4().to_string();
        let conn = self.conn.lock().unwrap();
        // Handle NULL connection_id uniqueness manually because SQLite treats NULL != NULL in UNIQUE
        let existing_id: Option<String> = if let Some(cid) = connection_id {
            conn.query_row(
                "SELECT id FROM pii_rules WHERE connection_id = ?1 AND lower(table_name) = lower(?2) AND lower(column_name) = lower(?3)",
                params![cid, table_name, column_name],
                |r| r.get(0),
            )
            .ok()
        } else {
            conn.query_row(
                "SELECT id FROM pii_rules WHERE connection_id IS NULL AND lower(table_name) = lower(?1) AND lower(column_name) = lower(?2)",
                params![table_name, column_name],
                |r| r.get(0),
            )
            .ok()
        };

        let target_id = if let Some(eid) = existing_id {
            conn.execute(
                "UPDATE pii_rules
                 SET table_name = ?1, column_name = ?2, pii_class = ?3, mask_strategy = ?4,
                     enabled = ?5, updated_at = ?6
                 WHERE id = ?7",
                params![
                    table_name,
                    column_name,
                    pii_class,
                    mask_strategy,
                    i64::from(enabled),
                    now,
                    eid,
                ],
            )?;
            eid
        } else {
            conn.execute(
                "INSERT INTO pii_rules (
                    id, connection_id, table_name, column_name, pii_class, mask_strategy,
                    enabled, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
                params![
                    id,
                    connection_id,
                    table_name,
                    column_name,
                    pii_class,
                    mask_strategy,
                    i64::from(enabled),
                    now,
                ],
            )?;
            id
        };

        let rec = conn.query_row(
            "SELECT id, connection_id, table_name, column_name, pii_class, mask_strategy,
                    enabled, created_at, updated_at
             FROM pii_rules WHERE id = ?1",
            params![target_id],
            map_pii_rule_row,
        )?;
        Ok(rec)
    }

    pub fn delete_pii_rule(&self, id: &str) -> Result<(), StorageError> {
        let conn = self.conn.lock().unwrap();
        let affected = conn.execute("DELETE FROM pii_rules WHERE id = ?1", params![id])?;
        if affected == 0 {
            return Err(StorageError::NotFound(format!("pii_rule '{id}'")));
        }
        Ok(())
    }

    pub fn get_app_setting(&self, key: &str) -> Result<Option<String>, StorageError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT value_json FROM app_settings WHERE key = ?1")?;
        let mut rows = stmt.query(params![key])?;
        if let Some(row) = rows.next()? {
            Ok(Some(row.get(0)?))
        } else {
            Ok(None)
        }
    }

    pub fn set_app_setting(&self, key: &str, value_json: &str) -> Result<(), StorageError> {
        reject_plaintext_secrets("app_settings.value_json", value_json)?;
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO app_settings (key, value_json, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
                 value_json = excluded.value_json,
                 updated_at = excluded.updated_at",
            params![key, value_json, now],
        )?;
        Ok(())
    }

    pub fn delete_app_setting(&self, key: &str) -> Result<bool, StorageError> {
        let conn = self.conn.lock().unwrap();
        let affected = conn.execute("DELETE FROM app_settings WHERE key = ?1", params![key])?;
        Ok(affected > 0)
    }

    pub fn clear_query_history(&self) -> Result<usize, StorageError> {
        let conn = self.conn.lock().unwrap();
        let affected = conn.execute("DELETE FROM query_history", [])?;
        Ok(affected)
    }

    pub fn count_connections(&self) -> Result<usize, StorageError> {
        let conn = self.conn.lock().unwrap();
        let count: i64 =
            conn.query_row("SELECT COUNT(*) FROM connections", [], |r| r.get(0))?;
        Ok(count.max(0) as usize)
    }

    pub fn count_saved_queries(&self) -> Result<usize, StorageError> {
        let conn = self.conn.lock().unwrap();
        let count: i64 =
            conn.query_row("SELECT COUNT(*) FROM saved_queries", [], |r| r.get(0))?;
        Ok(count.max(0) as usize)
    }

    pub fn count_query_history(&self) -> Result<usize, StorageError> {
        let conn = self.conn.lock().unwrap();
        let count: i64 =
            conn.query_row("SELECT COUNT(*) FROM query_history", [], |r| r.get(0))?;
        Ok(count.max(0) as usize)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiiRuleRecord {
    pub id: String,
    pub connection_id: Option<String>,
    pub table_name: String,
    pub column_name: String,
    pub pii_class: String,
    pub mask_strategy: String,
    pub enabled: bool,
    pub created_at: String,
    pub updated_at: String,
}

fn map_pii_rule_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<PiiRuleRecord> {
    Ok(PiiRuleRecord {
        id: r.get(0)?,
        connection_id: r.get(1)?,
        table_name: r.get(2)?,
        column_name: r.get(3)?,
        pii_class: r.get(4)?,
        mask_strategy: r.get(5)?,
        enabled: r.get::<_, i64>(6)? != 0,
        created_at: r.get(7)?,
        updated_at: r.get(8)?,
    })
}

fn map_connection_row(
    r: &rusqlite::Row<'_>,
) -> rusqlite::Result<Result<ConnectionRecord, StorageError>> {
    let engine_str: String = r.get(2)?;
    let env_str: String = r.get(3)?;
    let fav_int: i64 = r.get(6)?;
    let sort_order: i64 = r.get(7)?;
    let port_opt: Option<i64> = r.get(9)?;
    let ro_int: i64 = r.get(16)?;
    let gen_int: i64 = r.get(17)?;

    let engine = match engine_from_str(&engine_str) {
        Ok(e) => e,
        Err(err) => return Ok(Err(err)),
    };
    let environment = match Environment::from_db_str(&env_str) {
        Ok(e) => e,
        Err(err) => return Ok(Err(err)),
    };

    Ok(Ok(ConnectionRecord {
        id: r.get(0)?,
        name: r.get(1)?,
        engine,
        environment,
        group_name: r.get(4)?,
        default_schema: r.get(5)?,
        favorite: fav_int != 0,
        sort_order,
        host: r.get(8)?,
        port: port_opt.map(|p| p as u16),
        database_name: r.get(10)?,
        username: r.get(11)?,
        credential_ref: r.get(12)?,
        tls_config_json: r.get(13)?,
        ssh_config_json: r.get(14)?,
        proxy_config_json: r.get(15)?,
        readonly_default: ro_int != 0,
        conn_generation: gen_int as u64,
        schema_hash: r.get(18)?,
        created_at: r.get(19)?,
        updated_at: r.get(20)?,
        last_connected_at: r.get(21)?,
    }))
}

fn map_saved_query_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<SavedQueryRecord> {
    Ok(SavedQueryRecord {
        id: r.get(0)?,
        connection_id: r.get(1)?,
        title: r.get(2)?,
        sql_text: r.get(3)?,
        folder: r.get(4)?,
        pinned: r.get::<_, i64>(5)? != 0,
        created_at: r.get(6)?,
        updated_at: r.get(7)?,
    })
}
