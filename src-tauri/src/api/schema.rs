use crate::drivers::{
    EngineKind, ForeignKeyMeta, IndexMeta, RoutineMeta, TableMeta, TriggerMeta, ViewMeta,
};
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
pub struct IndexDraft {
    pub name: String,
    pub columns: Vec<String>,
    #[serde(default)]
    pub unique: bool,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub where_clause: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckConstraintDraft {
    pub name: String,
    pub expression: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableOptionsDraft {
    #[serde(default)]
    pub comment: Option<String>,
    #[serde(default)]
    pub charset: Option<String>,
    #[serde(default)]
    pub collation: Option<String>,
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
    pub existing_indexes: Vec<IndexDraft>,
    #[serde(default)]
    pub desired_indexes: Vec<IndexDraft>,
    #[serde(default)]
    pub existing_checks: Vec<CheckConstraintDraft>,
    #[serde(default)]
    pub desired_checks: Vec<CheckConstraintDraft>,
    #[serde(default)]
    pub table_options: TableOptionsDraft,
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
    #[serde(default)]
    pub conn_id: Option<String>,
    #[serde(default)]
    pub generation: Option<u64>,
    #[serde(default)]
    pub schema_hash: Option<String>,
    #[serde(default)]
    pub ttl_seconds: u64,
    #[serde(default)]
    pub expires_at_epoch_ms: Option<u64>,
    #[serde(default)]
    pub diff_summary: Vec<String>,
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
    feed(b"schema-v3");
    feed(prefix.as_bytes());

    for t in &sorted {
        feed(t.schema.as_deref().unwrap_or("").as_bytes());
        feed(t.name.as_bytes());
        for c in &t.columns {
            feed(c.name.as_bytes());
            feed(c.data_type.as_bytes());
            feed(&[u8::from(c.nullable), u8::from(c.is_primary_key)]);
        }
        let grouped_fks = crate::drivers::group_foreign_keys(&t.foreign_keys);
        for fk in grouped_fks {
            feed(b"fk");
            feed(fk.canonical_key().as_bytes());
        }
    }

    format!("{prefix}-{}t-{hash:016x}", sorted.len())
}

/// Computes a deterministic hash across the unified object model (tables, views, indexes,
/// triggers, routines). When non-table slices are all empty, returns the exact same hash as
/// `compute_stable_schema_hash` so existing callers and ER layouts remain compatible.
pub fn compute_full_schema_hash(
    engine: EngineKind,
    tables: &[TableMeta],
    views: &[ViewMeta],
    indexes: &[IndexMeta],
    triggers: &[TriggerMeta],
    routines: &[RoutineMeta],
) -> String {
    if views.is_empty() && indexes.is_empty() && triggers.is_empty() && routines.is_empty() {
        return compute_stable_schema_hash(engine, tables);
    }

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
    feed(b"schema-v4");
    feed(prefix.as_bytes());

    let mut sorted_tables: Vec<&TableMeta> = tables.iter().collect();
    sorted_tables.sort_by(|a, b| {
        a.schema
            .as_deref()
            .unwrap_or("")
            .cmp(b.schema.as_deref().unwrap_or(""))
            .then_with(|| a.name.cmp(&b.name))
    });
    for t in &sorted_tables {
        feed(b"t");
        feed(t.schema.as_deref().unwrap_or("").as_bytes());
        feed(t.name.as_bytes());
        for c in &t.columns {
            feed(c.name.as_bytes());
            feed(c.data_type.as_bytes());
            feed(&[u8::from(c.nullable), u8::from(c.is_primary_key)]);
        }
        for fk in crate::drivers::group_foreign_keys(&t.foreign_keys) {
            feed(b"fk");
            feed(fk.canonical_key().as_bytes());
        }
    }

    let mut sorted_views: Vec<&ViewMeta> = views.iter().collect();
    sorted_views.sort_by(|a, b| {
        a.schema
            .as_deref()
            .unwrap_or("")
            .cmp(b.schema.as_deref().unwrap_or(""))
            .then_with(|| a.name.cmp(&b.name))
    });
    for v in &sorted_views {
        feed(b"v");
        feed(v.schema.as_deref().unwrap_or("").as_bytes());
        feed(v.name.as_bytes());
        feed(&[u8::from(v.is_materialized)]);
        feed(v.definition_sql.as_deref().unwrap_or("").as_bytes());
    }

    let mut sorted_indexes: Vec<&IndexMeta> = indexes.iter().collect();
    sorted_indexes.sort_by(|a, b| {
        a.schema
            .as_deref()
            .unwrap_or("")
            .cmp(b.schema.as_deref().unwrap_or(""))
            .then_with(|| a.table_name.cmp(&b.table_name))
            .then_with(|| a.name.cmp(&b.name))
    });
    for idx in &sorted_indexes {
        feed(b"i");
        feed(idx.schema.as_deref().unwrap_or("").as_bytes());
        feed(idx.table_name.as_bytes());
        feed(idx.name.as_bytes());
        feed(&[u8::from(idx.unique), u8::from(idx.is_primary)]);
        for col in &idx.columns {
            feed(col.as_bytes());
        }
    }

    let mut sorted_triggers: Vec<&TriggerMeta> = triggers.iter().collect();
    sorted_triggers.sort_by(|a, b| {
        a.schema
            .as_deref()
            .unwrap_or("")
            .cmp(b.schema.as_deref().unwrap_or(""))
            .then_with(|| a.table_name.cmp(&b.table_name))
            .then_with(|| a.name.cmp(&b.name))
    });
    for tr in &sorted_triggers {
        feed(b"tr");
        feed(tr.schema.as_deref().unwrap_or("").as_bytes());
        feed(tr.table_name.as_bytes());
        feed(tr.name.as_bytes());
        feed(tr.definition_sql.as_deref().unwrap_or("").as_bytes());
    }

    let mut sorted_routines: Vec<&RoutineMeta> = routines.iter().collect();
    sorted_routines.sort_by(|a, b| {
        a.schema
            .as_deref()
            .unwrap_or("")
            .cmp(b.schema.as_deref().unwrap_or(""))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| {
                a.arguments
                    .as_deref()
                    .unwrap_or("")
                    .cmp(b.arguments.as_deref().unwrap_or(""))
            })
    });
    for r in &sorted_routines {
        feed(b"r");
        feed(r.schema.as_deref().unwrap_or("").as_bytes());
        feed(r.name.as_bytes());
        feed(format!("{:?}", r.kind).as_bytes());
        feed(r.arguments.as_deref().unwrap_or("").as_bytes());
        feed(r.definition_sql.as_deref().unwrap_or("").as_bytes());
    }

    format!("{prefix}-{}t-{hash:016x}", sorted_tables.len())
}
