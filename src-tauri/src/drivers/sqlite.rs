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
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| DriverError::Internal(e.to_string()))?
                .filter_map(Result::ok)
                .collect();

            // R6-06: Read authoritative WITHOUT ROWID bit (`wr`) from `PRAGMA table_list`
            // instead of substring-searching `sqlite_master.sql` (which can false-positive on defaults).
            let mut without_rowid_by_table: HashMap<String, bool> = HashMap::new();
            if let Ok(mut tl_stmt) = conn.prepare("PRAGMA table_list") {
                if let Ok(rows) = tl_stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(4)?,
                    ))
                }) {
                    for (schema, tbl_name, wr) in rows.filter_map(Result::ok) {
                        if schema.eq_ignore_ascii_case("main") {
                            without_rowid_by_table.insert(tbl_name.to_ascii_lowercase(), wr != 0);
                        }
                    }
                }
            }

            // First pass: collect columns & ordered primary-key column lists per table so
            // implicit foreign keys (`REFERENCES ParentTable` with NULL `to` column) can be
            // accurately paired by PK ordinal rather than fabricating `"id"`.
            let mut pk_cols_by_table: HashMap<String, Vec<String>> = HashMap::new();
            let mut cols_by_table: Vec<(String, Vec<ColumnMeta>)> =
                Vec::with_capacity(table_names.len());

            for name in &table_names {
                let is_without_rowid = *without_rowid_by_table
                    .get(&name.to_ascii_lowercase())
                    .unwrap_or(&false);

                // R5-08: In SQLite, `INTEGER PRIMARY KEY DESC` (on a rowid table) is NOT a rowid
                // alias — SQLite creates an `origin = 'pk'` autoindex and allows NULL values!
                let idx_pragma = format!("PRAGMA index_list(\"{}\")", name.replace('"', "\"\""));
                let has_pk_autoindex = conn
                    .prepare(&idx_pragma)
                    .ok()
                    .and_then(|mut istmt| {
                        istmt
                            .query_map([], |r| r.get::<_, String>(3))
                            .ok()
                            .map(|rows| {
                                rows.filter_map(Result::ok)
                                    .any(|origin| origin.eq_ignore_ascii_case("pk"))
                            })
                    })
                    .unwrap_or(false);

                let pragma = format!("PRAGMA table_info(\"{}\")", name.replace('"', "\"\""));
                let mut cstmt = conn
                    .prepare(&pragma)
                    .map_err(|e| DriverError::Internal(e.to_string()))?;
                let raw_cols: Vec<(String, String, i64, i64)> = cstmt
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)?,
                            r.get::<_, i64>(5)?,
                        ))
                    })
                    .map_err(|e| DriverError::Internal(e.to_string()))?
                    .filter_map(Result::ok)
                    .collect();

                let mut pk_ordered: Vec<(i64, String)> = raw_cols
                    .iter()
                    .filter(|(_, _, _, pk_ord)| *pk_ord > 0)
                    .map(|(col_name, _, _, pk_ord)| (*pk_ord, col_name.clone()))
                    .collect();
                pk_ordered.sort_by_key(|(ord, _)| *ord);
                let pk_count = pk_ordered.len();
                pk_cols_by_table.insert(
                    name.to_ascii_lowercase(),
                    pk_ordered.into_iter().map(|(_, c)| c).collect(),
                );

                let cols: Vec<ColumnMeta> = raw_cols
                    .into_iter()
                    .map(|(col_name, data_type, notnull, pk_ord)| {
                        let is_primary_key = pk_ord > 0;
                        // In SQLite, when `notnull == 0`:
                        // - `WITHOUT ROWID` tables enforce NOT NULL on all PK columns.
                        // - Otherwise ONLY a true rowid alias (`INTEGER PRIMARY KEY` without DESC,
                        //   which has NO `origin='pk'` index in `PRAGMA index_list`) is non-null.
                        // - `INTEGER PRIMARY KEY DESC` and `TEXT PRIMARY KEY` allow NULL!
                        let is_true_integer_rowid_pk = pk_count == 1
                            && is_primary_key
                            && data_type.trim().eq_ignore_ascii_case("INTEGER")
                            && !has_pk_autoindex;
                        let is_implicitly_not_null =
                            is_true_integer_rowid_pk || (is_without_rowid && is_primary_key);
                        let nullable = (notnull == 0) && !is_implicitly_not_null;
                        ColumnMeta {
                            name: col_name,
                            data_type,
                            nullable,
                            is_primary_key,
                        }
                    })
                    .collect();
                cols_by_table.push((name.clone(), cols));
            }

            // Second pass: resolve foreign keys preserving constraint group `id`, `seq`,
            // parent PK ordinal resolution, and `on_update` / `on_delete` referential actions (R6-01, R6-02).
            let mut tables = Vec::with_capacity(cols_by_table.len());
            for (name, cols) in cols_by_table {
                let fk_pragma =
                    format!("PRAGMA foreign_key_list(\"{}\")", name.replace('"', "\"\""));
                let foreign_keys: Vec<ForeignKeyMeta> = conn
                    .prepare(&fk_pragma)
                    .ok()
                    .map(|mut fstmt| {
                        fstmt
                            .query_map([], |r| {
                                let constraint_id = r.get::<_, i64>(0)?;
                                let seq = r.get::<_, i64>(1)?;
                                let to_table = r.get::<_, String>(2)?;
                                let from_column = r.get::<_, String>(3)?;
                                let raw_to_col = r.get::<_, Option<String>>(4)?;
                                let raw_on_update = r.get::<_, Option<String>>(5)?;
                                let raw_on_delete = r.get::<_, Option<String>>(6)?;
                                let to_column = match raw_to_col.filter(|s| !s.is_empty()) {
                                    Some(explicit) => explicit,
                                    None => pk_cols_by_table
                                        .get(&to_table.to_ascii_lowercase())
                                        .and_then(|pks| {
                                            usize::try_from(seq).ok().and_then(|i| pks.get(i))
                                        })
                                        .cloned()
                                        .unwrap_or_else(|| "(unknown)".to_string()),
                                };
                                let norm_upd =
                                    crate::drivers::normalize_fk_action(raw_on_update.as_deref());
                                let norm_del =
                                    crate::drivers::normalize_fk_action(raw_on_delete.as_deref());
                                Ok(ForeignKeyMeta {
                                    to_table,
                                    from_column,
                                    to_column,
                                    constraint_id: Some(constraint_id),
                                    seq,
                                    on_update: if norm_upd == "NO ACTION" {
                                        None
                                    } else {
                                        Some(norm_upd)
                                    },
                                    on_delete: if norm_del == "NO ACTION" {
                                        None
                                    } else {
                                        Some(norm_del)
                                    },
                                })
                            })
                            .ok()
                            .map(|rows| rows.filter_map(Result::ok).collect())
                            .unwrap_or_default()
                    })
                    .unwrap_or_default();

                let count_sql = format!("SELECT COUNT(*) FROM \"{}\"", name.replace('"', "\"\""));
                let row_count_estimate = conn
                    .query_row(&count_sql, [], |r| r.get::<_, i64>(0))
                    .ok()
                    .and_then(|n| u64::try_from(n).ok());

                tables.push(TableMeta {
                    schema: Some("main".into()),
                    name,
                    columns: cols,
                    foreign_keys,
                    row_count_estimate,
                });
            }

            // R5-04 + R6-01/02: Deterministic, versioned, field-delimited schema_hash covering table names,
            // column names, types, nullability, primary-key flags, grouped composite FKs, and referential actions.
            let schema_hash =
                crate::api::schema::compute_stable_schema_hash(EngineKind::Sqlite, &tables);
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
