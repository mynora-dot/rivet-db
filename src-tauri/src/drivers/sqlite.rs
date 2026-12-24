use crate::api::protocol_v1::ValueEnvelopeV2;
use crate::drivers::error::DriverError;
use crate::drivers::{
    ColumnMeta, ConnectionGeneration, ConnectionLease, DriverCapabilities, DriverConnectionConfig,
    DriverFuture, EngineKind, PingInfo, RivetDriver, SchemaSnapshot, TableMeta,
};
use crate::sqlite::{open_readonly_worker_conn, value_ref_to_envelope_v2};
use rusqlite::Connection;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

/// Guard ensuring `precision_unknown = true` values are never silently written back as exact values.
pub fn ensure_writable_envelope_v2(val: &ValueEnvelopeV2) -> Result<(), DriverError> {
    if let ValueEnvelopeV2::Float64 {
        precision_unknown: true,
        ..
    } = val
    {
        return Err(DriverError::PrecisionLoss(
            "refusing write-back of SQLite value with precision_unknown=true".into(),
        ));
    }
    Ok(())
}

/// Probes all columns of a single SQLite query row into `ValueEnvelopeV2` along with storage classes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqliteProbedCell {
    pub column_name: String,
    pub declared_type: Option<String>,
    pub storage_class: &'static str,
    pub envelope: ValueEnvelopeV2,
}

pub fn probe_sqlite_query_v2(
    db_path: &Path,
    sql: &str,
) -> Result<Vec<Vec<SqliteProbedCell>>, DriverError> {
    let conn = open_readonly_worker_conn(db_path)
        .map_err(|e| DriverError::ConnectionFailed(e.to_string()))?;
    probe_sqlite_conn_v2(&conn, sql)
}

pub fn probe_sqlite_conn_v2(
    conn: &Connection,
    sql: &str,
) -> Result<Vec<Vec<SqliteProbedCell>>, DriverError> {
    // Collect declared column types from local table metadata (requires no extra rusqlite features)
    let mut decl_by_col: HashMap<String, String> = HashMap::new();
    if let Ok(mut tstmt) = conn.prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'",
    ) {
        if let Ok(tnames) = tstmt.query_map([], |r| r.get::<_, String>(0)) {
            for tname in tnames.flatten() {
                let pragma = format!("PRAGMA table_info(\"{}\")", tname.replace('"', "\"\""));
                if let Ok(mut cstmt) = conn.prepare(&pragma) {
                    if let Ok(crows) = cstmt.query_map([], |r| {
                        Ok((r.get::<_, String>(1)?, r.get::<_, String>(2)?))
                    }) {
                        for (cname, ctype) in crows.flatten() {
                            if !ctype.is_empty() {
                                decl_by_col.entry(cname).or_insert(ctype);
                            }
                        }
                    }
                }
            }
        }
    }

    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| DriverError::InvalidRequest(e.to_string()))?;
    let col_count = stmt.column_count();
    let col_meta: Vec<(String, Option<String>)> = (0..col_count)
        .map(|i| {
            let name = stmt.column_name(i).unwrap_or("col").to_string();
            let decl = decl_by_col.get(&name).cloned();
            (name, decl)
        })
        .collect();

    let mut rows_out = Vec::new();
    let mut rows = stmt
        .query([])
        .map_err(|e| DriverError::Internal(e.to_string()))?;
    while let Some(row) = rows
        .next()
        .map_err(|e| DriverError::Internal(e.to_string()))?
    {
        let mut probed = Vec::with_capacity(col_count);
        for (idx, (name, decl)) in col_meta.iter().enumerate() {
            let vr = row
                .get_ref(idx)
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            let storage_class = match vr {
                rusqlite::types::ValueRef::Null => "NULL",
                rusqlite::types::ValueRef::Integer(_) => "INTEGER",
                rusqlite::types::ValueRef::Real(_) => "REAL",
                rusqlite::types::ValueRef::Text(_) => "TEXT",
                rusqlite::types::ValueRef::Blob(_) => "BLOB",
            };
            let envelope = value_ref_to_envelope_v2(vr, decl.as_deref());
            probed.push(SqliteProbedCell {
                column_name: name.clone(),
                declared_type: decl.clone(),
                storage_class,
                envelope,
            });
        }
        rows_out.push(probed);
    }
    Ok(rows_out)
}

#[derive(Default)]
pub struct SqliteDriver {
    /// Stores file paths per `conn_id` — never shares `!Sync` `rusqlite::Connection` across threads.
    paths: Mutex<HashMap<String, PathBuf>>,
}

impl SqliteDriver {
    pub fn new() -> Self {
        Self::default()
    }

    /// Resolves the SQLite database file path bound to `lease` without sharing any `!Sync` Connection.
    pub fn resolve_db_path(&self, lease: &ConnectionLease) -> Result<PathBuf, DriverError> {
        self.paths
            .lock()
            .unwrap()
            .get(&lease.conn_id)
            .cloned()
            .ok_or_else(|| DriverError::ConnectionClosed(lease.conn_id.clone()))
    }
}

impl RivetDriver for SqliteDriver {
    fn kind(&self) -> EngineKind {
        EngineKind::Sqlite
    }

    fn capabilities(&self) -> DriverCapabilities {
        DriverCapabilities {
            transactions: true,
            read_only_session: true,
            keyset_paging: true,
            server_cancel: true,
            explain_json: false,
            savepoints: true,
            decimal_text: false,
            unsigned_integer: false,
        }
    }

    fn connect(&self, cfg: DriverConnectionConfig) -> DriverFuture<'_, ConnectionLease> {
        Box::pin(async move {
            let path = PathBuf::from(&cfg.database);
            // Validate connectivity on a short-lived local connection
            let _conn = open_readonly_worker_conn(&path)
                .map_err(|e| DriverError::ConnectionFailed(e.to_string()))?;
            self.paths.lock().unwrap().insert(cfg.conn_id.clone(), path);
            Ok(ConnectionLease {
                conn_id: cfg.conn_id,
                generation: ConnectionGeneration(1),
            })
        })
    }

    fn ping(&self, lease: ConnectionLease) -> DriverFuture<'_, PingInfo> {
        Box::pin(async move {
            let path = self
                .paths
                .lock()
                .unwrap()
                .get(&lease.conn_id)
                .cloned()
                .ok_or_else(|| DriverError::ConnectionClosed(lease.conn_id.clone()))?;
            let t0 = Instant::now();
            let conn = open_readonly_worker_conn(&path)
                .map_err(|e| DriverError::ConnectionFailed(e.to_string()))?;
            let ver: String = conn
                .query_row("SELECT sqlite_version()", [], |r| r.get(0))
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            Ok(PingInfo {
                latency_ms: t0.elapsed().as_millis() as u64,
                server_version: format!("SQLite {ver}"),
            })
        })
    }

    fn schema_snapshot(&self, lease: ConnectionLease) -> DriverFuture<'_, SchemaSnapshot> {
        Box::pin(async move {
            let path = self
                .paths
                .lock()
                .unwrap()
                .get(&lease.conn_id)
                .cloned()
                .ok_or_else(|| DriverError::ConnectionClosed(lease.conn_id.clone()))?;
            let conn = open_readonly_worker_conn(&path)
                .map_err(|e| DriverError::ConnectionFailed(e.to_string()))?;
            let mut stmt = conn
                .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
                .map_err(|e| DriverError::Internal(e.to_string()))?;
            let table_names: Vec<String> = stmt
                .query_map([], |r| r.get(0))
                .map_err(|e| DriverError::Internal(e.to_string()))?
                .filter_map(Result::ok)
                .collect();

            let mut tables = Vec::with_capacity(table_names.len());
            for name in table_names {
                let pragma = format!("PRAGMA table_info(\"{}\")", name.replace('"', "\"\""));
                let mut cstmt = conn
                    .prepare(&pragma)
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let cols: Vec<ColumnMeta> = cstmt
                    .query_map([], |r| {
                        Ok(ColumnMeta {
                            name: r.get(1)?,
                            data_type: r.get(2)?,
                            nullable: r.get::<_, i64>(3)? == 0,
                            is_primary_key: r.get::<_, i64>(5)? > 0,
                        })
                    })
                    .map_err(|e| DriverError::Internal(e.to_string()))?
                    .filter_map(Result::ok)
                    .collect();
                tables.push(TableMeta {
                    schema: Some("main".into()),
                    name,
                    columns: cols,
                });
            }

            let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
            let prime: u64 = 0x0000_0100_0000_01b3;
            for t in &tables {
                for &b in t.name.as_bytes() {
                    hash ^= u64::from(b);
                    hash = hash.wrapping_mul(prime);
                }
                for c in &t.columns {
                    for &b in c.name.as_bytes().iter().chain(c.data_type.as_bytes()) {
                        hash ^= u64::from(b);
                        hash = hash.wrapping_mul(prime);
                    }
                }
            }
            let schema_hash = format!("sqlite-{}t-{hash:016x}", tables.len());
            Ok(SchemaSnapshot {
                conn_id: lease.conn_id,
                generation: lease.generation.0,
                schema_hash,
                tables,
            })
        })
    }

    fn disconnect(&self, lease: ConnectionLease) -> DriverFuture<'_, ()> {
        Box::pin(async move {
            self.paths.lock().unwrap().remove(&lease.conn_id);
            Ok(())
        })
    }
}
