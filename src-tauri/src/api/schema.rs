use crate::drivers::{EngineKind, TableMeta};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaSnapshotRequest {
    pub conn_id: String,
    pub generation: u64,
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
    feed(prefix.as_bytes());

    for t in &sorted {
        feed(t.schema.as_deref().unwrap_or("").as_bytes());
        feed(t.name.as_bytes());
        for c in &t.columns {
            feed(c.name.as_bytes());
            feed(c.data_type.as_bytes());
            feed(&[u8::from(c.nullable), u8::from(c.is_primary_key)]);
        }
    }

    format!("{prefix}-{}t-{hash:016x}", sorted.len())
}
