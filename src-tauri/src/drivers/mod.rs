pub mod cancel;
pub mod error;
pub mod lease;
pub mod mysql;
pub mod postgres;
pub mod redis;
pub mod sqlite;
pub mod tunnel;
pub mod value;

use crate::api::connection::{CatalogDiscoveryResponse, ProxyConfig, SshConfig, TlsConfig};
use crate::drivers::error::DriverError;
use crate::drivers::mysql::MysqlDriver;
use crate::drivers::postgres::PostgresDriver;
use crate::drivers::sqlite::SqliteDriver;
use crate::security::keyring::SecretBytes;
use serde::{Deserialize, Serialize};
use std::fmt;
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

/// Transient resolved secrets passed ONLY into driver `connect()`.
/// Cleared before storing `DriverConnectionConfig` in `ConnectionRegistry`.
#[derive(Clone, Default)]
pub struct ResolvedDriverSecrets {
    pub db_password: Option<SecretBytes>,
    pub tls_client_key_pem: Option<SecretBytes>,
    pub ssh_password: Option<SecretBytes>,
    pub ssh_private_key_pem: Option<SecretBytes>,
    pub ssh_passphrase: Option<SecretBytes>,
    pub proxy_password: Option<SecretBytes>,
}

impl fmt::Debug for ResolvedDriverSecrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResolvedDriverSecrets")
            .field("db_password", &self.db_password.is_some())
            .field("tls_client_key_pem", &self.tls_client_key_pem.is_some())
            .field("ssh_password", &self.ssh_password.is_some())
            .field("ssh_private_key_pem", &self.ssh_private_key_pem.is_some())
            .field("ssh_passphrase", &self.ssh_passphrase.is_some())
            .field("proxy_password", &self.proxy_password.is_some())
            .finish()
    }
}

#[derive(Debug, Clone)]
pub struct DriverConnectionConfig {
    pub conn_id: String,
    pub engine: EngineKind,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database: String,
    pub default_schema: Option<String>,
    pub username: Option<String>,
    /// Secret reference only — never stored in `rivet_meta.db` or logs.
    pub credential_ref: Option<String>,
    /// Optional ephemeral connection URI used exclusively in memory during Spike 2 integration tests.
    pub ephemeral_uri: Option<String>,
    pub read_only: bool,
    pub tls: TlsConfig,
    pub ssh: SshConfig,
    pub proxy: ProxyConfig,
    pub resolved_secrets: ResolvedDriverSecrets,
}

impl Default for DriverConnectionConfig {
    fn default() -> Self {
        Self {
            conn_id: String::new(),
            engine: EngineKind::Sqlite,
            host: None,
            port: None,
            database: String::new(),
            default_schema: None,
            username: None,
            credential_ref: None,
            ephemeral_uri: None,
            read_only: false,
            tls: TlsConfig::default(),
            ssh: SshConfig::default(),
            proxy: ProxyConfig::default(),
            resolved_secrets: ResolvedDriverSecrets::default(),
        }
    }
}

impl DriverConnectionConfig {
    /// Returns a copy stripped of all transient secret material for long-lived registry storage.
    pub fn sanitized(&self) -> Self {
        Self {
            ephemeral_uri: None,
            resolved_secrets: ResolvedDriverSecrets::default(),
            ..self.clone()
        }
    }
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
    /// Approximate or exact row count for sidebar / Objects display (never included in `schema_hash`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_count_estimate: Option<u64>,
    /// Data length in bytes (e.g., MySQL DATA_LENGTH / PG pg_relation_size).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_length_bytes: Option<u64>,
    /// Storage engine (e.g., InnoDB / MyISAM / heap / SQLite).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    /// Last modification timestamp formatted as `YYYY-MM-DD HH:MM:SS` when available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_time: Option<String>,
    /// Table comment / description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SchemaObjectKind {
    Table,
    View,
    Index,
    Trigger,
    Function,
    Procedure,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewMeta {
    pub schema: Option<String>,
    pub name: String,
    #[serde(default)]
    pub columns: Vec<ColumnMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition_sql: Option<String>,
    #[serde(default)]
    pub is_materialized: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexMeta {
    pub schema: Option<String>,
    pub name: String,
    pub table_name: String,
    #[serde(default)]
    pub columns: Vec<String>,
    #[serde(default)]
    pub unique: bool,
    #[serde(default)]
    pub is_primary: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition_sql: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerMeta {
    pub schema: Option<String>,
    pub name: String,
    pub table_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timing: Option<String>,
    #[serde(default)]
    pub events: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition_sql: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RoutineKind {
    Function,
    Procedure,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutineMeta {
    pub schema: Option<String>,
    pub name: String,
    pub kind: RoutineKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub return_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arguments: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition_sql: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaSnapshot {
    pub conn_id: String,
    pub generation: u64,
    pub schema_hash: String,
    #[serde(default)]
    pub schemas: Vec<String>,
    pub tables: Vec<TableMeta>,
    #[serde(default)]
    pub views: Vec<ViewMeta>,
    #[serde(default)]
    pub indexes: Vec<IndexMeta>,
    #[serde(default)]
    pub triggers: Vec<TriggerMeta>,
    #[serde(default)]
    pub routines: Vec<RoutineMeta>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaObjectListResponse {
    pub conn_id: String,
    pub generation: u64,
    pub schema: Option<String>,
    pub kind: SchemaObjectKind,
    #[serde(default)]
    pub tables: Vec<TableMeta>,
    #[serde(default)]
    pub views: Vec<ViewMeta>,
    #[serde(default)]
    pub indexes: Vec<IndexMeta>,
    #[serde(default)]
    pub triggers: Vec<TriggerMeta>,
    #[serde(default)]
    pub routines: Vec<RoutineMeta>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaObjectDetail {
    pub conn_id: String,
    pub generation: u64,
    pub kind: SchemaObjectKind,
    pub schema: Option<String>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_name: Option<String>,
    pub ddl_sql: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table: Option<TableMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view: Option<ViewMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<IndexMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<TriggerMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routine: Option<RoutineMeta>,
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

    pub async fn discover_catalog(
        &self,
        lease: &ConnectionLease,
    ) -> Result<CatalogDiscoveryResponse, DriverError> {
        match self {
            Self::Sqlite(d) => d.discover_catalog(lease).await,
            Self::Mysql(d) => d.discover_catalog(lease).await,
            Self::Postgres(d) => d.discover_catalog(lease).await,
        }
    }

    pub async fn list_objects(
        &self,
        lease: &ConnectionLease,
        schema: Option<&str>,
        kind: SchemaObjectKind,
    ) -> Result<SchemaObjectListResponse, DriverError> {
        match self {
            Self::Sqlite(d) => d.list_objects(lease, schema, kind).await,
            Self::Mysql(d) => d.list_objects(lease, schema, kind).await,
            Self::Postgres(d) => d.list_objects(lease, schema, kind).await,
        }
    }

    pub async fn object_detail(
        &self,
        lease: &ConnectionLease,
        schema: Option<&str>,
        kind: SchemaObjectKind,
        name: &str,
        table_name: Option<&str>,
    ) -> Result<SchemaObjectDetail, DriverError> {
        match self {
            Self::Sqlite(d) => d.object_detail(lease, schema, kind, name, table_name).await,
            Self::Mysql(d) => d.object_detail(lease, schema, kind, name, table_name).await,
            Self::Postgres(d) => d.object_detail(lease, schema, kind, name, table_name).await,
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
