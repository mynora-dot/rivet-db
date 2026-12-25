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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableMeta {
    pub schema: Option<String>,
    pub name: String,
    pub columns: Vec<ColumnMeta>,
    #[serde(default)]
    pub foreign_keys: Vec<ForeignKeyMeta>,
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
