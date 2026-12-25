use crate::api::protocol_v1::ValueEnvelopeV2;
use crate::drivers::error::DriverError;
use crate::drivers::{
    ColumnMeta, ConnectionGeneration, ConnectionLease, DriverCapabilities, DriverConnectionConfig,
    DriverFuture, EngineKind, ForeignKeyMeta, PingInfo, RivetDriver, SchemaSnapshot, TableMeta,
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

/// Extracts table identifiers referenced after `FROM` / `JOIN` clauses in a SQL query
/// without pulling unrelated tables from `sqlite_master`.
fn extract_referenced_sqlite_tables(sql: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    let bytes = sql.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // Line comment --
        if b == b'-' && bytes.get(i + 1) == Some(&b'-') {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Block comment /* ... */
        if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        // Single-quoted string literal: skip contents
        if b == b'\'' {
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\'' {
                    if bytes.get(i + 1) == Some(&b'\'') {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            tokens.push("''".to_string());
            continue;
        }
        // Quoted identifier ("...", `...`, [...])
        if b == b'"' || b == b'`' || b == b'[' {
            let close = if b == b'[' { b']' } else { b };
            i += 1;
            let start = i;
            let mut out = String::new();
            while i < bytes.len() {
                if bytes[i] == close {
                    if close != b']' && bytes.get(i + 1) == Some(&close) {
                        out.push(close as char);
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                out.push(bytes[i] as char);
                i += 1;
            }
            let _ = start;
            tokens.push(out);
            continue;
        }
        // Punctuation
        if matches!(b, b',' | b'(' | b')' | b';' | b'.') {
            tokens.push((b as char).to_string());
            i += 1;
            continue;
        }
        // Bare identifier / keyword
        let start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && !matches!(
                bytes[i],
                b',' | b'(' | b')' | b';' | b'.' | b'\'' | b'"' | b'`'
            )
        {
            i += 1;
        }
        if let Ok(s) = std::str::from_utf8(&bytes[start..i]) {
            tokens.push(s.to_string());
        }
    }

    let mut tables = Vec::new();
    let push_table = |tables: &mut Vec<String>, candidate: &str| {
        if !matches!(candidate, "(" | ")" | "," | ";" | "''")
            && !tables
                .iter()
                .any(|t: &String| t.eq_ignore_ascii_case(candidate))
        {
            tables.push(candidate.to_string());
        }
    };
    let is_clause_stopper = |tok: &str| {
        matches!(
            tok.to_ascii_uppercase().as_str(),
            "WHERE"
                | "GROUP"
                | "ORDER"
                | "LIMIT"
                | "OFFSET"
                | "HAVING"
                | "UNION"
                | "INTERSECT"
                | "EXCEPT"
                | "WINDOW"
                | "JOIN"
                | "INNER"
                | "LEFT"
                | "RIGHT"
                | "FULL"
                | "CROSS"
                | "NATURAL"
                | "ON"
                | "USING"
                | ")"
                | ";"
        )
    };

    let mut idx = 0;
    while idx < tokens.len() {
        let upper = tokens[idx].to_ascii_uppercase();
        if upper == "FROM" {
            let mut next = idx + 1;
            // Parse all comma-separated table references in FROM clause (`FROM a, b`, `FROM a AS x, b y`)
            while next < tokens.len() && !is_clause_stopper(&tokens[next]) {
                if tokens[next] == "(" {
                    break;
                }
                if next + 2 < tokens.len() && tokens[next + 1] == "." {
                    next += 2;
                }
                push_table(&mut tables, &tokens[next]);
                next += 1;
                // Skip optional alias (`AS alias` or bare `alias`) until `,` or clause stopper
                while next < tokens.len()
                    && tokens[next] != ","
                    && !is_clause_stopper(&tokens[next])
                {
                    next += 1;
                }
                if next < tokens.len() && tokens[next] == "," {
                    next += 1;
                    continue;
                }
                break;
            }
        } else if upper == "JOIN" {
            let mut next = idx + 1;
            if next < tokens.len() && tokens[next] != "(" {
                if next + 2 < tokens.len() && tokens[next + 1] == "." {
                    next += 2;
                }
                push_table(&mut tables, &tokens[next]);
            }
        }
        idx += 1;
    }
    tables
}

/// Resolves SQLite declared column types ONLY from tables actually referenced by `sql`.
/// If multiple referenced tables declare the same column name with different types,
/// the column is omitted so callers fall back safely to SQLite's runtime storage class
/// rather than leaking types across unrelated tables.
pub fn collect_sqlite_declared_types_for_sql(
    conn: &Connection,
    sql: &str,
) -> HashMap<String, String> {
    let referenced = extract_referenced_sqlite_tables(sql);
    if referenced.is_empty() {
        return HashMap::new();
    }

    let mut decl_by_col: HashMap<String, Option<String>> = HashMap::new();
    for tname in referenced {
        let pragma = format!("PRAGMA table_info(\"{}\")", tname.replace('"', "\"\""));
        if let Ok(mut cstmt) = conn.prepare(&pragma) {
            if let Ok(crows) =
                cstmt.query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
            {
                for (cname, ctype) in crows.flatten() {
                    if ctype.is_empty() {
                        continue;
                    }
                    decl_by_col
                        .entry(cname)
                        .and_modify(|existing| {
                            if existing.as_deref() != Some(ctype.as_str()) {
                                *existing = None; // ambiguous across joined tables
                            }
                        })
                        .or_insert(Some(ctype));
                }
            }
        }
    }

    decl_by_col
        .into_iter()
        .filter_map(|(k, v)| v.map(|t| (k, t)))
        .collect()
}

pub fn probe_sqlite_conn_v2(
    conn: &Connection,
    sql: &str,
) -> Result<Vec<Vec<SqliteProbedCell>>, DriverError> {
    // Collect declared column types strictly from tables referenced by `sql`
    let decl_by_col = collect_sqlite_declared_types_for_sql(conn, sql);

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

    /// Registers a validated local SQLite path synchronously during runtime startup.
    pub fn register_local_path(&self, conn_id: impl Into<String>, path: PathBuf) {
        self.paths.lock().unwrap().insert(conn_id.into(), path);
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
                let raw_cols: Vec<(String, String, i64, bool)> = cstmt
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)?,
                            r.get::<_, i64>(5)? > 0,
                        ))
                    })
                    .map_err(|e| DriverError::Internal(e.to_string()))?
                    .filter_map(Result::ok)
                    .collect();
                let pk_count = raw_cols.iter().filter(|(_, _, _, is_pk)| *is_pk).count();
                let cols: Vec<ColumnMeta> = raw_cols
                    .into_iter()
                    .map(|(col_name, data_type, notnull, is_primary_key)| {
                        // In SQLite, ONLY a single-column `INTEGER PRIMARY KEY` (exact rowid alias)
                        // is implicitly non-null when `notnull == 0`; plain `TEXT PRIMARY KEY`
                        // without `NOT NULL` can genuinely store NULLs!
                        let is_integer_rowid_pk = pk_count == 1
                            && is_primary_key
                            && data_type.trim().eq_ignore_ascii_case("INTEGER");
                        let nullable = (notnull == 0) && !is_integer_rowid_pk;
                        ColumnMeta {
                            name: col_name,
                            data_type,
                            nullable,
                            is_primary_key,
                        }
                    })
                    .collect();
                let fk_pragma =
                    format!("PRAGMA foreign_key_list(\"{}\")", name.replace('"', "\"\""));
                let foreign_keys: Vec<ForeignKeyMeta> = conn
                    .prepare(&fk_pragma)
                    .ok()
                    .map(|mut fstmt| {
                        fstmt
                            .query_map([], |r| {
                                Ok(ForeignKeyMeta {
                                    to_table: r.get::<_, String>(2)?,
                                    from_column: r.get::<_, String>(3)?,
                                    to_column: r
                                        .get::<_, Option<String>>(4)?
                                        .unwrap_or_else(|| "id".to_string()),
                                })
                            })
                            .ok()
                            .map(|rows| rows.filter_map(Result::ok).collect())
                            .unwrap_or_default()
                    })
                    .unwrap_or_default();

                tables.push(TableMeta {
                    schema: Some("main".into()),
                    name,
                    columns: cols,
                    foreign_keys,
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
                for fk in &t.foreign_keys {
                    for &b in fk
                        .from_column
                        .as_bytes()
                        .iter()
                        .chain(fk.to_table.as_bytes())
                        .chain(fk.to_column.as_bytes())
                    {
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
