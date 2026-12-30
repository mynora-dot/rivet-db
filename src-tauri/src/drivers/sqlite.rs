use crate::api::connection::CatalogDiscoveryResponse;
use crate::api::protocol_v1::ValueEnvelopeV2;
use crate::drivers::error::DriverError;
use crate::drivers::{
    ColumnMeta, ConnectionGeneration, ConnectionLease, DriverCapabilities, DriverConnectionConfig,
    DriverFuture, EngineKind, ForeignKeyMeta, IndexMeta, PingInfo, RivetDriver, SchemaObjectDetail,
    SchemaObjectKind, SchemaObjectListResponse, SchemaSnapshot, TableMeta, TriggerMeta, ViewMeta,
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

impl SqliteDriver {
    pub async fn discover_catalog(
        &self,
        lease: &ConnectionLease,
    ) -> Result<CatalogDiscoveryResponse, DriverError> {
        let path = self
            .paths
            .lock()
            .unwrap()
            .get(&lease.conn_id)
            .cloned()
            .ok_or_else(|| DriverError::ConnectionClosed(lease.conn_id.clone()))?;
        let conn = open_readonly_worker_conn(&path)
            .map_err(|e| DriverError::ConnectionFailed(e.to_string()))?;
        let mut databases = Vec::new();
        if let Ok(mut stmt) = conn.prepare("PRAGMA database_list") {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(1)) {
                for name in rows.flatten() {
                    databases.push(name);
                }
            }
        }
        if databases.is_empty() {
            databases.push("main".into());
        }
        Ok(CatalogDiscoveryResponse {
            engine: EngineKind::Sqlite,
            current_database: Some("main".into()),
            current_schema: Some("main".into()),
            databases,
            schemas: vec!["main".into()],
        })
    }

    pub async fn list_objects(
        &self,
        lease: &ConnectionLease,
        schema: Option<&str>,
        kind: SchemaObjectKind,
    ) -> Result<SchemaObjectListResponse, DriverError> {
        let path = self
            .paths
            .lock()
            .unwrap()
            .get(&lease.conn_id)
            .cloned()
            .ok_or_else(|| DriverError::ConnectionClosed(lease.conn_id.clone()))?;
        let conn = open_readonly_worker_conn(&path)
            .map_err(|e| DriverError::ConnectionFailed(e.to_string()))?;
        let effective_schema = schema
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("main")
            .to_string();

        let mut resp = SchemaObjectListResponse {
            conn_id: lease.conn_id.clone(),
            generation: lease.generation.0,
            schema: Some(effective_schema),
            kind,
            tables: Vec::new(),
            views: Vec::new(),
            indexes: Vec::new(),
            triggers: Vec::new(),
            routines: Vec::new(),
        };

        match kind {
            SchemaObjectKind::Table => {
                resp.tables = collect_sqlite_tables(&conn)?;
            }
            SchemaObjectKind::View => {
                resp.views = collect_sqlite_views(&conn)?;
            }
            SchemaObjectKind::Index => {
                resp.indexes = collect_sqlite_indexes(&conn)?;
            }
            SchemaObjectKind::Trigger => {
                resp.triggers = collect_sqlite_triggers(&conn)?;
            }
            SchemaObjectKind::Function | SchemaObjectKind::Procedure => {
                // SQLite does not persist server-side stored functions or procedures
            }
        }
        Ok(resp)
    }

    pub async fn object_detail(
        &self,
        lease: &ConnectionLease,
        schema: Option<&str>,
        kind: SchemaObjectKind,
        name: &str,
        table_name: Option<&str>,
    ) -> Result<SchemaObjectDetail, DriverError> {
        let path = self
            .paths
            .lock()
            .unwrap()
            .get(&lease.conn_id)
            .cloned()
            .ok_or_else(|| DriverError::ConnectionClosed(lease.conn_id.clone()))?;
        let conn = open_readonly_worker_conn(&path)
            .map_err(|e| DriverError::ConnectionFailed(e.to_string()))?;
        let effective_schema = schema
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("main")
            .to_string();

        let lookup_master_sql = |obj_type: &str, obj_name: &str| -> Option<String> {
            conn.query_row(
                "SELECT sql FROM sqlite_master WHERE type = ?1 AND name = ?2",
                rusqlite::params![obj_type, obj_name],
                |r| r.get::<_, Option<String>>(0),
            )
            .ok()
            .flatten()
        };

        match kind {
            SchemaObjectKind::Table => {
                let tables = collect_sqlite_tables(&conn)?;
                let tbl = tables.into_iter().find(|t| t.name == name).ok_or_else(|| {
                    DriverError::InvalidRequest(format!("table '{name}' not found"))
                })?;
                let ddl = lookup_master_sql("table", name)
                    .map(|s| {
                        if s.trim_end().ends_with(';') {
                            s
                        } else {
                            format!("{s};")
                        }
                    })
                    .unwrap_or_else(|| synthesize_sqlite_table_ddl(&tbl));
                Ok(SchemaObjectDetail {
                    conn_id: lease.conn_id.clone(),
                    generation: lease.generation.0,
                    kind,
                    schema: Some(effective_schema),
                    name: tbl.name.clone(),
                    table_name: Some(tbl.name.clone()),
                    ddl_sql: ddl,
                    table: Some(tbl),
                    view: None,
                    index: None,
                    trigger: None,
                    routine: None,
                })
            }
            SchemaObjectKind::View => {
                let views = collect_sqlite_views(&conn)?;
                let v = views.into_iter().find(|v| v.name == name).ok_or_else(|| {
                    DriverError::InvalidRequest(format!("view '{name}' not found"))
                })?;
                let ddl = v
                    .definition_sql
                    .clone()
                    .map(|s| {
                        if s.trim_end().ends_with(';') {
                            s
                        } else {
                            format!("{s};")
                        }
                    })
                    .unwrap_or_default();
                Ok(SchemaObjectDetail {
                    conn_id: lease.conn_id.clone(),
                    generation: lease.generation.0,
                    kind,
                    schema: Some(effective_schema),
                    name: v.name.clone(),
                    table_name: None,
                    ddl_sql: ddl,
                    table: None,
                    view: Some(v),
                    index: None,
                    trigger: None,
                    routine: None,
                })
            }
            SchemaObjectKind::Index => {
                let indexes = collect_sqlite_indexes(&conn)?;
                let idx = indexes
                    .into_iter()
                    .find(|i| {
                        i.name == name
                            && table_name.is_none_or(|t| t.is_empty() || i.table_name == t)
                    })
                    .ok_or_else(|| {
                        DriverError::InvalidRequest(format!("index '{name}' not found"))
                    })?;
                let ddl = idx
                    .definition_sql
                    .clone()
                    .map(|s| {
                        if s.trim_end().ends_with(';') {
                            s
                        } else {
                            format!("{s};")
                        }
                    })
                    .unwrap_or_else(|| {
                        let uniq = if idx.unique { "UNIQUE " } else { "" };
                        let cols = idx
                            .columns
                            .iter()
                            .map(|c| format!("\"{}\"", c.replace('"', "\"\"")))
                            .collect::<Vec<_>>()
                            .join(", ");
                        format!(
                            "CREATE {uniq}INDEX \"{}\" ON \"{}\" ({cols});",
                            idx.name.replace('"', "\"\""),
                            idx.table_name.replace('"', "\"\"")
                        )
                    });
                Ok(SchemaObjectDetail {
                    conn_id: lease.conn_id.clone(),
                    generation: lease.generation.0,
                    kind,
                    schema: Some(effective_schema),
                    name: idx.name.clone(),
                    table_name: Some(idx.table_name.clone()),
                    ddl_sql: ddl,
                    table: None,
                    view: None,
                    index: Some(idx),
                    trigger: None,
                    routine: None,
                })
            }
            SchemaObjectKind::Trigger => {
                let triggers = collect_sqlite_triggers(&conn)?;
                let tr = triggers
                    .into_iter()
                    .find(|t| t.name == name)
                    .ok_or_else(|| {
                        DriverError::InvalidRequest(format!("trigger '{name}' not found"))
                    })?;
                let ddl = tr
                    .definition_sql
                    .clone()
                    .map(|s| {
                        if s.trim_end().ends_with(';') {
                            s
                        } else {
                            format!("{s};")
                        }
                    })
                    .unwrap_or_default();
                Ok(SchemaObjectDetail {
                    conn_id: lease.conn_id.clone(),
                    generation: lease.generation.0,
                    kind,
                    schema: Some(effective_schema),
                    name: tr.name.clone(),
                    table_name: Some(tr.table_name.clone()),
                    ddl_sql: ddl,
                    table: None,
                    view: None,
                    index: None,
                    trigger: Some(tr),
                    routine: None,
                })
            }
            SchemaObjectKind::Function | SchemaObjectKind::Procedure => {
                Err(DriverError::UnsupportedCapability(
                    "SQLite does not support persistent stored functions or procedures".into(),
                ))
            }
        }
    }
}

fn collect_sqlite_tables(conn: &Connection) -> Result<Vec<TableMeta>, DriverError> {
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .map_err(|e| DriverError::Internal(e.to_string()))?;
    let table_names: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| DriverError::Internal(e.to_string()))?
        .filter_map(Result::ok)
        .collect();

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

    let mut pk_cols_by_table: HashMap<String, Vec<String>> = HashMap::new();
    let mut cols_by_table: Vec<(String, Vec<ColumnMeta>)> = Vec::with_capacity(table_names.len());

    for name in &table_names {
        let is_without_rowid = *without_rowid_by_table
            .get(&name.to_ascii_lowercase())
            .unwrap_or(&false);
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

    let mut tables = Vec::with_capacity(cols_by_table.len());
    for (name, cols) in cols_by_table {
        let fk_pragma = format!("PRAGMA foreign_key_list(\"{}\")", name.replace('"', "\"\""));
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
                                .and_then(|pks| usize::try_from(seq).ok().and_then(|i| pks.get(i)))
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
            data_length_bytes: None,
            engine: Some("SQLite".into()),
            update_time: None,
            comment: None,
        });
    }
    Ok(tables)
}

fn collect_sqlite_views(conn: &Connection) -> Result<Vec<ViewMeta>, DriverError> {
    let mut stmt = conn
        .prepare("SELECT name, sql FROM sqlite_master WHERE type='view' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .map_err(|e| DriverError::Internal(e.to_string()))?;
    let rows: Vec<(String, Option<String>)> = stmt
        .query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .map_err(|e| DriverError::Internal(e.to_string()))?
        .filter_map(Result::ok)
        .collect();

    let mut out = Vec::with_capacity(rows.len());
    for (name, sql) in rows {
        let pragma = format!("PRAGMA table_info(\"{}\")", name.replace('"', "\"\""));
        let columns: Vec<ColumnMeta> = conn
            .prepare(&pragma)
            .ok()
            .map(|mut cstmt| {
                cstmt
                    .query_map([], |r| {
                        Ok(ColumnMeta {
                            name: r.get::<_, String>(1)?,
                            data_type: r.get::<_, String>(2)?,
                            nullable: r.get::<_, i64>(3)? == 0,
                            is_primary_key: false,
                        })
                    })
                    .ok()
                    .map(|rs| rs.filter_map(Result::ok).collect())
                    .unwrap_or_default()
            })
            .unwrap_or_default();
        out.push(ViewMeta {
            schema: Some("main".into()),
            name,
            columns,
            definition_sql: sql,
            is_materialized: false,
        });
    }
    Ok(out)
}

fn collect_sqlite_indexes(conn: &Connection) -> Result<Vec<IndexMeta>, DriverError> {
    let mut tstmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .map_err(|e| DriverError::Internal(e.to_string()))?;
    let tables: Vec<String> = tstmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| DriverError::Internal(e.to_string()))?
        .filter_map(Result::ok)
        .collect();

    let mut sql_by_name: HashMap<String, Option<String>> = HashMap::new();
    if let Ok(mut istmt) = conn.prepare("SELECT name, sql FROM sqlite_master WHERE type='index'") {
        if let Ok(rows) = istmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        }) {
            for (n, s) in rows.filter_map(Result::ok) {
                sql_by_name.insert(n, s);
            }
        }
    }

    let mut out = Vec::new();
    for tbl in tables {
        let il_sql = format!("PRAGMA index_list(\"{}\")", tbl.replace('"', "\"\""));
        let raw_indexes: Vec<(String, bool, String)> = conn
            .prepare(&il_sql)
            .ok()
            .map(|mut stmt| {
                stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)? != 0,
                        r.get::<_, String>(3)?,
                    ))
                })
                .ok()
                .map(|rs| rs.filter_map(Result::ok).collect())
                .unwrap_or_default()
            })
            .unwrap_or_default();

        for (idx_name, unique, origin) in raw_indexes {
            let info_sql = format!("PRAGMA index_info(\"{}\")", idx_name.replace('"', "\"\""));
            let mut cols_ord: Vec<(i64, String)> = conn
                .prepare(&info_sql)
                .ok()
                .map(|mut stmt| {
                    stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, Option<String>>(2)?
                                .unwrap_or_else(|| "(expr)".into()),
                        ))
                    })
                    .ok()
                    .map(|rs| rs.filter_map(Result::ok).collect())
                    .unwrap_or_default()
                })
                .unwrap_or_default();
            cols_ord.sort_by_key(|(ord, _)| *ord);
            let columns = cols_ord.into_iter().map(|(_, c)| c).collect();
            let definition_sql = sql_by_name.get(&idx_name).cloned().flatten();

            out.push(IndexMeta {
                schema: Some("main".into()),
                name: idx_name,
                table_name: tbl.clone(),
                columns,
                unique,
                is_primary: origin.eq_ignore_ascii_case("pk"),
                method: Some("btree".into()),
                definition_sql,
            });
        }
    }
    out.sort_by(|a, b| {
        a.table_name
            .cmp(&b.table_name)
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(out)
}

fn collect_sqlite_triggers(conn: &Connection) -> Result<Vec<TriggerMeta>, DriverError> {
    let mut stmt = conn
        .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='trigger' ORDER BY tbl_name, name")
        .map_err(|e| DriverError::Internal(e.to_string()))?;
    let rows: Vec<(String, String, Option<String>)> = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(|e| DriverError::Internal(e.to_string()))?
        .filter_map(Result::ok)
        .collect();

    let mut out = Vec::with_capacity(rows.len());
    for (name, table_name, sql) in rows {
        let (timing, events) = parse_sqlite_trigger_header(sql.as_deref().unwrap_or(""));
        out.push(TriggerMeta {
            schema: Some("main".into()),
            name,
            table_name,
            timing,
            events,
            definition_sql: sql,
        });
    }
    Ok(out)
}

fn parse_sqlite_trigger_header(sql: &str) -> (Option<String>, Vec<String>) {
    let upper = sql.to_ascii_uppercase();
    let timing = if upper.contains(" INSTEAD OF ") {
        Some("INSTEAD OF".to_string())
    } else if upper.contains(" BEFORE ") {
        Some("BEFORE".to_string())
    } else if upper.contains(" AFTER ") {
        Some("AFTER".to_string())
    } else {
        None
    };
    let mut events = Vec::new();
    for kw in ["INSERT", "UPDATE", "DELETE"] {
        if upper.contains(&format!(" {kw} ")) || upper.contains(&format!(" {kw}\n")) {
            events.push(kw.to_string());
        }
    }
    (timing, events)
}

fn synthesize_sqlite_table_ddl(tbl: &TableMeta) -> String {
    let q = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
    let pks: Vec<String> = tbl
        .columns
        .iter()
        .filter(|c| c.is_primary_key)
        .map(|c| q(&c.name))
        .collect();
    let mut lines: Vec<String> = tbl
        .columns
        .iter()
        .map(|c| {
            let mut s = format!(
                "  {} {}",
                q(&c.name),
                if c.data_type.is_empty() {
                    "TEXT"
                } else {
                    &c.data_type
                }
            );
            if !c.nullable {
                s.push_str(" NOT NULL");
            }
            s
        })
        .collect();
    if !pks.is_empty() {
        lines.push(format!("  PRIMARY KEY ({})", pks.join(", ")));
    }
    format!("CREATE TABLE {} (\n{}\n);", q(&tbl.name), lines.join(",\n"))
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
            if cfg.database.trim() != ":memory:" && !path.exists() {
                return Err(DriverError::FileNotFound(format!(
                    "SQLite file not found: {}",
                    cfg.database
                )));
            }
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

            let tables = collect_sqlite_tables(&conn)?;
            let views = collect_sqlite_views(&conn)?;
            let indexes = collect_sqlite_indexes(&conn)?;
            let triggers = collect_sqlite_triggers(&conn)?;
            let schema_hash = crate::api::schema::compute_full_schema_hash(
                EngineKind::Sqlite,
                &tables,
                &views,
                &indexes,
                &triggers,
                &[],
            );
            Ok(SchemaSnapshot {
                conn_id: lease.conn_id,
                generation: lease.generation.0,
                schema_hash,
                schemas: vec!["main".into()],
                tables,
                views,
                indexes,
                triggers,
                routines: Vec::new(),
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
