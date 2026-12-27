use crate::api::protocol_v1::{ApiError, ErrorCode};
use chrono::Utc;
use rusqlite::{params, Connection};
use thiserror::Error;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct MetaSchemaVersion(pub i64);

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("SQLite storage error: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("migration v{version} checksum mismatch: expected {expected}, found {actual}")]
    ChecksumMismatch {
        version: i64,
        expected: String,
        actual: String,
    },
    #[error("non-monotonic migration version sequence: expected v{expected}, found v{actual}")]
    VersionSequence { expected: i64, actual: i64 },
    #[error("database schema version v{db_version} is newer than supported v{supported_version}")]
    UnsupportedFutureVersion {
        db_version: i64,
        supported_version: i64,
    },
    #[error("plaintext secret rejected from rivet_meta.db: {0}")]
    SecretRejected(String),
    #[error("record not found: {0}")]
    NotFound(String),
}

impl From<StorageError> for ApiError {
    fn from(err: StorageError) -> Self {
        let code = match &err {
            StorageError::ChecksumMismatch { .. }
            | StorageError::VersionSequence { .. }
            | StorageError::UnsupportedFutureVersion { .. } => ErrorCode::MigrationInvalid,
            StorageError::SecretRejected(_) => ErrorCode::InvalidRequest,
            StorageError::NotFound(_) => ErrorCode::InvalidRequest,
            StorageError::Sql(_) | StorageError::Io(_) => ErrorCode::Internal,
        };
        ApiError::new(code, err.to_string())
    }
}

#[derive(Debug, Clone, Copy)]
pub struct MigrationSpec {
    pub version: i64,
    pub name: &'static str,
    pub sql: &'static str,
    pub checksum: &'static str,
}

/// Deterministic FNV-1a 64-bit checksum for migration SQL integrity verification.
pub fn compute_migration_checksum(sql: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let prime: u64 = 0x0000_0100_0000_01b3;
    for &b in sql.as_bytes() {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(prime);
    }
    format!("fnv1a64:{hash:016x}")
}

pub const MIGRATION_V1_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS meta_migrations (
    version      INTEGER PRIMARY KEY,
    applied_at   TEXT NOT NULL,
    checksum     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS connections (
    id                    TEXT PRIMARY KEY,
    name                  TEXT NOT NULL,
    engine                TEXT NOT NULL CHECK (engine IN ('sqlite','mysql','postgres')),
    environment           TEXT NOT NULL CHECK (environment IN ('DEV','STAGING','PROD')),
    group_name            TEXT,
    host                  TEXT,
    port                  INTEGER CHECK (port IS NULL OR port BETWEEN 1 AND 65535),
    database_name         TEXT NOT NULL,
    username              TEXT,
    credential_ref        TEXT,
    tls_config_json       TEXT NOT NULL DEFAULT '{}',
    ssh_config_json       TEXT NOT NULL DEFAULT '{}',
    readonly_default      INTEGER NOT NULL DEFAULT 0 CHECK (readonly_default IN (0,1)),
    conn_generation       INTEGER NOT NULL DEFAULT 1 CHECK (conn_generation >= 1),
    schema_hash           TEXT,
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL,
    last_connected_at     TEXT,
    UNIQUE(name, environment)
);

CREATE INDEX IF NOT EXISTS idx_connections_environment
    ON connections(environment, name);

CREATE TABLE IF NOT EXISTS saved_queries (
    id                    TEXT PRIMARY KEY,
    connection_id         TEXT,
    title                 TEXT NOT NULL,
    sql_text              TEXT NOT NULL,
    folder                TEXT,
    pinned                INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1)),
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL,
    FOREIGN KEY(connection_id) REFERENCES connections(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_saved_queries_connection_updated
    ON saved_queries(connection_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS query_history (
    id                    TEXT PRIMARY KEY,
    connection_id         TEXT,
    task_id               TEXT,
    generation            INTEGER NOT NULL,
    statement_hash        TEXT NOT NULL,
    sql_redacted          TEXT,
    status                TEXT NOT NULL CHECK (status IN ('completed','cancelled','failed','blocked')),
    duration_ms           INTEGER,
    rows_returned         INTEGER,
    rows_affected         INTEGER,
    error_code            TEXT,
    created_at            TEXT NOT NULL,
    FOREIGN KEY(connection_id) REFERENCES connections(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_query_history_connection_created
    ON query_history(connection_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_query_history_statement_hash
    ON query_history(statement_hash);

CREATE TABLE IF NOT EXISTS audit_records (
    id                    TEXT PRIMARY KEY,
    connection_id         TEXT,
    generation            INTEGER NOT NULL,
    owner_id_hash         TEXT NOT NULL,
    action                TEXT NOT NULL,
    request_hash          TEXT NOT NULL,
    target_object         TEXT,
    before_ciphertext     BLOB,
    after_ciphertext      BLOB,
    metadata_json         TEXT NOT NULL DEFAULT '{}',
    encryption_key_ref    TEXT,
    status                TEXT NOT NULL CHECK (status IN ('pending','committed','failed','compensated')),
    created_at            TEXT NOT NULL,
    expires_at            TEXT,
    FOREIGN KEY(connection_id) REFERENCES connections(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_records_connection_created
    ON audit_records(connection_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_records_request_hash
    ON audit_records(request_hash);

CREATE TABLE IF NOT EXISTS pii_rules (
    id                    TEXT PRIMARY KEY,
    connection_id         TEXT,
    table_name            TEXT NOT NULL,
    column_name           TEXT NOT NULL,
    pii_class             TEXT NOT NULL,
    mask_strategy         TEXT NOT NULL,
    enabled               INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL,
    FOREIGN KEY(connection_id) REFERENCES connections(id) ON DELETE CASCADE,
    UNIQUE(connection_id, table_name, column_name)
);

CREATE INDEX IF NOT EXISTS idx_pii_rules_lookup
    ON pii_rules(connection_id, table_name, enabled);

CREATE TABLE IF NOT EXISTS er_layouts (
    connection_id         TEXT NOT NULL,
    schema_hash           TEXT NOT NULL,
    layout_json           TEXT NOT NULL,
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL,
    PRIMARY KEY(connection_id, schema_hash),
    FOREIGN KEY(connection_id) REFERENCES connections(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_er_layouts_updated
    ON er_layouts(connection_id, updated_at DESC);
"#;

pub const MIGRATION_V2_SQL: &str = r#"
ALTER TABLE connections ADD COLUMN default_schema TEXT;
ALTER TABLE connections ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0,1));
ALTER TABLE connections ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE connections ADD COLUMN proxy_config_json TEXT NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS idx_connections_group_sort
    ON connections(favorite DESC, sort_order ASC, group_name ASC, name ASC);
"#;

pub const MIGRATION_V3_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS app_settings (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"#;

pub fn default_migrations() -> Vec<MigrationSpec> {
    // Computed deterministically from exact DDL bytes; if an applied DB row's checksum differs,
    // startup is blocked immediately.
    vec![
        MigrationSpec {
            version: 1,
            name: "001_initial_meta_schema",
            sql: MIGRATION_V1_SQL,
            checksum: "",
        },
        MigrationSpec {
            version: 2,
            name: "002_connection_wizard_v2",
            sql: MIGRATION_V2_SQL,
            checksum: "",
        },
        MigrationSpec {
            version: 3,
            name: "003_app_settings",
            sql: MIGRATION_V3_SQL,
            checksum: "",
        },
    ]
}

fn effective_checksum(spec: &MigrationSpec) -> String {
    if spec.checksum.is_empty() {
        compute_migration_checksum(spec.sql)
    } else {
        spec.checksum.to_string()
    }
}

pub fn configure_meta_pragmas(conn: &Connection) -> Result<(), StorageError> {
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;",
    )?;
    Ok(())
}

pub fn migrate_meta_db(conn: &mut Connection) -> Result<MetaSchemaVersion, StorageError> {
    let specs = default_migrations();
    migrate_meta_db_with(conn, &specs)
}

/// Applies monotonic, checksum-verified migrations inside `BEGIN IMMEDIATE` transactions.
/// Any checksum mismatch, version gap, or SQL error rolls back and blocks startup.
pub fn migrate_meta_db_with(
    conn: &mut Connection,
    specs: &[MigrationSpec],
) -> Result<MetaSchemaVersion, StorageError> {
    configure_meta_pragmas(conn)?;

    // Validate spec list itself is strictly monotonic 1..=N
    for (idx, spec) in specs.iter().enumerate() {
        let expected = (idx as i64) + 1;
        if spec.version != expected {
            return Err(StorageError::VersionSequence {
                expected,
                actual: spec.version,
            });
        }
    }

    conn.execute_batch("BEGIN IMMEDIATE")?;
    let outcome = apply_migrations_tx(conn, specs);
    match outcome {
        Ok(ver) => {
            conn.execute_batch("COMMIT")?;
            Ok(ver)
        }
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(err)
        }
    }
}

fn apply_migrations_tx(
    conn: &Connection,
    specs: &[MigrationSpec],
) -> Result<MetaSchemaVersion, StorageError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS meta_migrations (
            version      INTEGER PRIMARY KEY,
            applied_at   TEXT NOT NULL,
            checksum     TEXT NOT NULL
        );",
    )?;

    let mut applied: Vec<(i64, String)> = Vec::new();
    {
        let mut stmt =
            conn.prepare("SELECT version, checksum FROM meta_migrations ORDER BY version ASC")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            applied.push(row?);
        }
    }

    let max_supported = specs.last().map(|s| s.version).unwrap_or(0);
    if let Some((last_ver, _)) = applied.last() {
        if *last_ver > max_supported {
            return Err(StorageError::UnsupportedFutureVersion {
                db_version: *last_ver,
                supported_version: max_supported,
            });
        }
    }

    // Verify contiguous applied versions and exact checksums
    for (idx, (db_ver, db_checksum)) in applied.iter().enumerate() {
        let expected_ver = (idx as i64) + 1;
        if *db_ver != expected_ver {
            return Err(StorageError::VersionSequence {
                expected: expected_ver,
                actual: *db_ver,
            });
        }
        let spec = &specs[idx];
        let expected_checksum = effective_checksum(spec);
        if db_checksum != &expected_checksum {
            return Err(StorageError::ChecksumMismatch {
                version: *db_ver,
                expected: expected_checksum,
                actual: db_checksum.clone(),
            });
        }
    }

    let mut current_version = applied.last().map(|(v, _)| *v).unwrap_or(0);

    for spec in specs.iter().skip(applied.len()) {
        conn.execute_batch(spec.sql)?;
        let checksum = effective_checksum(spec);
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO meta_migrations (version, applied_at, checksum) VALUES (?1, ?2, ?3)",
            params![spec.version, now, checksum],
        )?;
        current_version = spec.version;
    }

    Ok(MetaSchemaVersion(current_version))
}
