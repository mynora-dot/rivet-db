use crate::drivers::{EngineKind, ForeignKeyMeta, TableMeta};
use crate::security::sql_guard::QualifiedName;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaSnapshotRequest {
    pub conn_id: String,
    pub generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnDraft {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub is_primary_key: bool,
    #[serde(default)]
    pub auto_increment: bool,
    #[serde(default)]
    pub default_expr: Option<String>,
    #[serde(default)]
    pub comment: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaDraft {
    pub source_engine: EngineKind,
    pub target_engine: EngineKind,
    pub table: QualifiedName,
    #[serde(default)]
    pub existing_columns: Vec<ColumnDraft>,
    pub desired_columns: Vec<ColumnDraft>,
    #[serde(default)]
    pub existing_foreign_keys: Vec<ForeignKeyMeta>,
    #[serde(default)]
    pub desired_foreign_keys: Vec<ForeignKeyMeta>,
    #[serde(default)]
    pub allow_destructive_drop: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WarningSeverity {
    Info,
    Warning,
    Danger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationWarning {
    pub severity: WarningSeverity,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedStatement {
    pub sql: String,
    pub destructive: bool,
    pub requires_confirmation: bool,
    pub commented_out: bool,
    pub lock_impact: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationPlanRequest {
    pub conn_id: String,
    pub generation: u64,
    pub draft: SchemaDraft,
    #[serde(default = "default_dry_run_true")]
    pub dry_run: bool,
}

fn default_dry_run_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationPlan {
    pub plan_id: String,
    pub source_engine: EngineKind,
    pub target_engine: EngineKind,
    pub executable: bool,
    pub dry_run: bool,
    pub statements: Vec<PlannedStatement>,
    pub warnings: Vec<MigrationWarning>,
}

/// Computes a deterministic, order-independent FNV-1a 64-bit schema hash across
/// `(engine, schema, table, columns)`. Used to bind ER layouts and detect schema drift.
pub fn compute_stable_schema_hash(engine: EngineKind, tables: &[TableMeta]) -> String {
    let mut sorted: Vec<&TableMeta> = tables.iter().collect();
    sorted.sort_by(|a, b| {
        a.schema
            .as_deref()
            .unwrap_or("")
            .cmp(b.schema.as_deref().unwrap_or(""))
            .then_with(|| a.name.cmp(&b.name))
    });

    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let prime: u64 = 0x0000_0100_0000_01b3;
    let mut feed = |bytes: &[u8]| {
        for &b in bytes {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(prime);
        }
        hash ^= 0xff;
        hash = hash.wrapping_mul(prime);
    };

    let prefix = match engine {
        EngineKind::Sqlite => "sqlite",
        EngineKind::Mysql => "mysql",
        EngineKind::Postgres => "postgres",
    };
    feed(b"schema-v2");
    feed(prefix.as_bytes());

    for t in &sorted {
        feed(t.schema.as_deref().unwrap_or("").as_bytes());
        feed(t.name.as_bytes());
        for c in &t.columns {
            feed(c.name.as_bytes());
            feed(c.data_type.as_bytes());
            feed(&[u8::from(c.nullable), u8::from(c.is_primary_key)]);
        }
        let mut sorted_fks: Vec<&ForeignKeyMeta> = t.foreign_keys.iter().collect();
        sorted_fks.sort_by(|a, b| {
            a.from_column
                .cmp(&b.from_column)
                .then_with(|| a.to_table.cmp(&b.to_table))
                .then_with(|| a.to_column.cmp(&b.to_column))
        });
        for fk in sorted_fks {
            feed(fk.from_column.as_bytes());
            feed(fk.to_table.as_bytes());
            feed(fk.to_column.as_bytes());
        }
    }

    format!("{prefix}-{}t-{hash:016x}", sorted.len())
}
