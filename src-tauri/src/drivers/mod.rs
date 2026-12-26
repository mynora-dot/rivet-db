pub mod cancel;
pub mod error;
pub mod lease;
pub mod mysql;
pub mod postgres;
pub mod redis;
pub mod sqlite;
pub mod value;

use crate::drivers::error::DriverError;
use crate::drivers::mysql::MysqlDriver;
use crate::drivers::postgres::PostgresDriver;
use crate::drivers::sqlite::SqliteDriver;
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::pin::Pin;

pub type DriverFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, DriverError>> + Send + 'a>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineKind {
    Sqlite,
    Mysql,
    Postgres,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverCapabilities {
    pub transactions: bool,
    pub read_only_session: bool,
    pub keyset_paging: bool,
    pub server_cancel: bool,
    pub explain_json: bool,
    pub savepoints: bool,
    pub decimal_text: bool,
    pub unsigned_integer: bool,
}

#[derive(Debug, Clone)]
pub struct DriverConnectionConfig {
    pub conn_id: String,
    pub engine: EngineKind,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database: String,
    pub username: Option<String>,
    /// Secret reference only — never stored in `rivet_meta.db` or logs.
    pub credential_ref: Option<String>,
    /// Optional ephemeral connection URI used exclusively in memory during Spike 2 integration tests.
    pub ephemeral_uri: Option<String>,
    pub read_only: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ConnectionGeneration(pub u64);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionLease {
    pub conn_id: String,
    pub generation: ConnectionGeneration,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendIdentity {
    pub server_instance: String,
    pub process_id: Option<u64>,
    pub fingerprint: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryLease {
    pub connection: ConnectionLease,
    pub task_id: String,
    pub backend: Option<BackendIdentity>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PingInfo {
    pub latency_ms: u64,
    pub server_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMeta {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub is_primary_key: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeyMeta {
    pub from_column: String,
    pub to_table: String,
    pub to_column: String,
    /// Optional constraint group identifier (e.g. SQLite `PRAGMA foreign_key_list` col 0 `id`)
    /// so multi-column composite foreign keys stay grouped into a single constraint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub constraint_id: Option<i64>,
    /// 0-based column ordinal within a composite foreign key (SQLite `seq`).
    #[serde(default)]
    pub seq: i64,
    /// Referential action on parent UPDATE (omitted/None when default "NO ACTION").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_update: Option<String>,
    /// Referential action on parent DELETE (omitted/None when default "NO ACTION").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_delete: Option<String>,
}

/// Canonical grouped representation of a single-column or composite foreign key constraint
/// including normalized referential actions (`ON UPDATE` / `ON DELETE`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupedForeignKey {
    pub to_table: String,
    pub from_columns: Vec<String>,
    pub to_columns: Vec<String>,
    pub on_update: String,
    pub on_delete: String,
}

/// Normalizes a SQL referential action string (`"no action"` / `None` -> `"NO ACTION"`).
pub fn normalize_fk_action(raw: Option<&str>) -> String {
    let trimmed = raw.unwrap_or("").trim();
    if trimmed.is_empty() {
        return "NO ACTION".to_string();
    }
    trimmed
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_uppercase()
}

pub fn is_valid_sql_fk_action(action: &str) -> bool {
    matches!(
        action,
        "NO ACTION" | "RESTRICT" | "CASCADE" | "SET NULL" | "SET DEFAULT"
    )
}

impl GroupedForeignKey {
    pub fn canonical_key(&self) -> String {
        let from_part = self
            .from_columns
            .iter()
            .map(|c| c.to_ascii_lowercase())
            .collect::<Vec<_>>()
            .join(",");
        let to_part = self
            .to_columns
            .iter()
            .map(|c| c.to_ascii_lowercase())
            .collect::<Vec<_>>()
            .join(",");
        format!(
            "({})->{}({})|u:{}|d:{}",
            from_part,
            self.to_table.to_ascii_lowercase(),
            to_part,
            self.on_update,
            self.on_delete
        )
    }

    pub fn format_actions_sql(&self) -> Result<String, String> {
        if !is_valid_sql_fk_action(&self.on_delete) {
            return Err(format!("unsupported ON DELETE action '{}'", self.on_delete));
        }
        if !is_valid_sql_fk_action(&self.on_update) {
            return Err(format!("unsupported ON UPDATE action '{}'", self.on_update));
        }
        let mut clause = String::new();
        if self.on_delete != "NO ACTION" {
            clause.push_str(&format!(" ON DELETE {}", self.on_delete));
        }
        if self.on_update != "NO ACTION" {
            clause.push_str(&format!(" ON UPDATE {}", self.on_update));
        }
        Ok(clause)
    }
}

/// Groups raw per-column `ForeignKeyMeta` entries by `constraint_id` (preserving exact `seq` order)
/// so composite foreign keys stay atomic across hashing, diffing, and DDL generation.
pub fn group_foreign_keys(fks: &[ForeignKeyMeta]) -> Vec<GroupedForeignKey> {
    use std::collections::BTreeMap;

    #[derive(PartialEq, Eq, PartialOrd, Ord)]
    enum GroupKey {
        Explicit(i64),
        Single(usize),
    }

    let mut groups: BTreeMap<GroupKey, Vec<&ForeignKeyMeta>> = BTreeMap::new();
    for (idx, fk) in fks.iter().enumerate() {
        let key = match fk.constraint_id {
            Some(cid) => GroupKey::Explicit(cid),
            None => GroupKey::Single(idx),
        };
        groups.entry(key).or_default().push(fk);
    }

    let mut out = Vec::with_capacity(groups.len());
    for (_, mut members) in groups {
        members.sort_by_key(|m| m.seq);
        let first = members[0];
        out.push(GroupedForeignKey {
            to_table: first.to_table.clone(),
            from_columns: members.iter().map(|m| m.from_column.clone()).collect(),
            to_columns: members.iter().map(|m| m.to_column.clone()).collect(),
            on_update: normalize_fk_action(first.on_update.as_deref()),
            on_delete: normalize_fk_action(first.on_delete.as_deref()),
        });
    }
    out.sort_by_key(|g| g.canonical_key());
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableMeta {
    pub schema: Option<String>,
    pub name: String,
    pub columns: Vec<ColumnMeta>,
    #[serde(default)]
    pub foreign_keys: Vec<ForeignKeyMeta>,
    /// Approximate or exact row count for sidebar display (never included in `schema_hash`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_count_estimate: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaSnapshot {
    pub conn_id: String,
    pub generation: u64,
    pub schema_hash: String,
    pub tables: Vec<TableMeta>,
}

/// Object-safe multi-engine driver trait (never exposes `sqlx::Database`).
pub trait RivetDriver: Send + Sync {
    fn kind(&self) -> EngineKind;
    fn capabilities(&self) -> DriverCapabilities;
    fn connect(&self, cfg: DriverConnectionConfig) -> DriverFuture<'_, ConnectionLease>;
    fn ping(&self, lease: ConnectionLease) -> DriverFuture<'_, PingInfo>;
    fn schema_snapshot(&self, lease: ConnectionLease) -> DriverFuture<'_, SchemaSnapshot>;
    fn disconnect(&self, lease: ConnectionLease) -> DriverFuture<'_, ()>;
}

/// Enum dispatch container for concrete engine drivers.
pub enum EngineDriver {
    Sqlite(SqliteDriver),
    Mysql(MysqlDriver),
    Postgres(PostgresDriver),
}

impl EngineDriver {
    pub fn as_driver(&self) -> &dyn RivetDriver {
        match self {
            Self::Sqlite(d) => d,
            Self::Mysql(d) => d,
            Self::Postgres(d) => d,
        }
    }

    pub fn sync_generation(&self, conn_id: &str, generation: u64) {
        match self {
            Self::Sqlite(_) => {}
            Self::Mysql(d) => d.sync_generation(conn_id, generation),
            Self::Postgres(d) => d.sync_generation(conn_id, generation),
        }
    }

    /// Resolves the SQLite file path for a dedicated OS worker thread (never shares a Connection).
    pub fn sqlite_db_path(
        &self,
        lease: &ConnectionLease,
    ) -> Result<std::path::PathBuf, DriverError> {
        match self {
            Self::Sqlite(d) => d.resolve_db_path(lease),
            Self::Mysql(_) | Self::Postgres(_) => Err(DriverError::UnsupportedCapability(
                "not a SQLite engine driver".into(),
            )),
        }
    }
}
