use crate::api::protocol_v1::{ApiError, ErrorCode, ValueEnvelopeV2};
use crate::drivers::sqlite::ensure_writable_envelope_v2;
use crate::drivers::{ConnectionGeneration, ConnectionLease, EngineKind};
use crate::security::audit::{
    hash_audit_field, AuditAction, AuditRecordInput, AuditSink, AuditStatus,
};
use crate::security::capability::{CapabilityScope, CapabilityStore};
use crate::security::sql_guard::QualifiedName;
use rusqlite::types::Value as SqliteValue;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyValue {
    pub column: String,
    pub value: ValueEnvelopeV2,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpectedColumnValue {
    pub column: String,
    pub value: ValueEnvelopeV2,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnEdit {
    pub column: String,
    pub value: ValueEnvelopeV2,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RowChange {
    #[serde(default)]
    pub primary_key: Vec<KeyValue>,
    #[serde(default)]
    pub version_column: Option<String>,
    #[serde(default)]
    pub expected_version: Option<ValueEnvelopeV2>,
    #[serde(default)]
    pub expected_values: Vec<ExpectedColumnValue>,
    #[serde(default)]
    pub edits: Vec<ColumnEdit>,
    #[serde(default)]
    pub delete: bool,
    #[serde(default)]
    pub insert: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictReason {
    VersionMismatch,
    ValueChanged,
    RowDeleted,
    DuplicateKey,
    ConstraintViolation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RowConflict {
    pub primary_key: Vec<KeyValue>,
    pub reason: ConflictReason,
    pub current_values: Option<Vec<ValueEnvelopeV2>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridCommitRequest {
    pub conn_id: String,
    pub generation: u64,
    pub owner_id: String,
    pub table: QualifiedName,
    pub primary_key_columns: Vec<String>,
    pub changes: Vec<RowChange>,
    #[serde(default = "default_atomic_true")]
    pub atomic: bool,
    #[serde(default)]
    pub write_capability: String,
}

fn default_atomic_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    pub audit_id: String,
    pub committed: usize,
    pub conflicts: Vec<RowConflict>,
}

/// Result of attempting a single optimistic row mutation inside a database transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RowApplyOutcome {
    Applied,
    Conflict(RowConflict),
}

/// Engine-agnostic transaction executor for staged grid mutations.
/// Implementations execute inside a real DB transaction (`BEGIN` / `SAVEPOINT` / `COMMIT` / `ROLLBACK`).
pub trait GridTxSession {
    /// Verifies client-supplied `primary_key_columns` against the live table's authoritative PK schema
    /// inside the open transaction before executing any row mutation.
    fn verify_primary_key(
        &mut self,
        _table: &QualifiedName,
        _pk_columns: &[String],
    ) -> Result<(), ApiError> {
        Ok(())
    }

    fn apply_row(
        &mut self,
        table: &QualifiedName,
        change: &RowChange,
    ) -> Result<RowApplyOutcome, ApiError>;
    fn commit(self: Box<Self>) -> Result<(), ApiError>;
    fn rollback(self: Box<Self>) -> Result<(), ApiError>;
}

pub trait GridTxBackend: Send + Sync {
    fn begin_tx(&self, lease: &ConnectionLease) -> Result<Box<dyn GridTxSession>, ApiError>;
}

/// Quotes an identifier safely for the target SQL dialect.
pub fn quote_ident_for_engine(engine: EngineKind, ident: &str) -> Result<String, ApiError> {
    if ident.trim().is_empty() || ident.contains('\0') {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "SQL identifier must be non-empty and contain no NUL bytes",
        ));
    }
    match engine {
        EngineKind::Mysql => Ok(format!("`{}`", ident.replace('`', "``"))),
        EngineKind::Postgres | EngineKind::Sqlite => {
            Ok(format!("\"{}\"", ident.replace('"', "\"\"")))
        }
    }
}

/// Quotes a PostgreSQL/SQLite standard double-quoted identifier safely.
pub fn quote_ident(ident: &str) -> Result<String, ApiError> {
    quote_ident_for_engine(EngineKind::Postgres, ident)
}

/// Builds a parameterized optimistic-lock `UPDATE` or `DELETE` SQL statement for PostgreSQL (`$n`).
pub fn build_optimistic_row_sql(
    table: &QualifiedName,
    change: &RowChange,
) -> Result<(String, Vec<ValueEnvelopeV2>), ApiError> {
    build_optimistic_row_sql_for_engine(EngineKind::Postgres, table, change)
}

/// Builds a dialect-specific parameterized optimistic-lock `UPDATE` or `DELETE` SQL statement.
/// - Uses `version_column = <placeholder>` when a version column is present.
/// - Otherwise includes EVERY `expected_values` column in the `WHERE` clause (with `IS NULL` for NULLs).
pub fn build_optimistic_row_sql_for_engine(
    engine: EngineKind,
    table: &QualifiedName,
    change: &RowChange,
) -> Result<(String, Vec<ValueEnvelopeV2>), ApiError> {
    let table_ref = match &table.schema {
        Some(s) => format!(
            "{}.{}",
            quote_ident_for_engine(engine, s)?,
            quote_ident_for_engine(engine, &table.name)?
        ),
        None => quote_ident_for_engine(engine, &table.name)?,
    };

    let mut params: Vec<ValueEnvelopeV2> = Vec::new();
    let mut next_placeholder = |val: ValueEnvelopeV2| -> String {
        params.push(val);
        match engine {
            EngineKind::Postgres => format!("${}", params.len()),
            EngineKind::Mysql | EngineKind::Sqlite => "?".to_string(),
        }
    };

    if change.insert {
        if change.delete {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "row change cannot be both insert and delete",
            ));
        }
        if change.edits.is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "row insert requires at least one column value",
            ));
        }
        let mut seen_cols: HashSet<String> = HashSet::with_capacity(change.edits.len());
        let mut cols = Vec::with_capacity(change.edits.len());
        let mut placeholders = Vec::with_capacity(change.edits.len());
        for edit in &change.edits {
            let norm = edit.column.to_ascii_lowercase();
            if !seen_cols.insert(norm) {
                return Err(ApiError::new(
                    ErrorCode::InvalidRequest,
                    format!(
                        "duplicate insert column '{}' (case-insensitive) is forbidden",
                        edit.column
                    ),
                ));
            }
            ensure_writable_envelope_v2(&edit.value).map_err(ApiError::from)?;
            cols.push(quote_ident_for_engine(engine, &edit.column)?);
            placeholders.push(next_placeholder(edit.value.clone()));
        }
        let sql = format!(
            "INSERT INTO {table_ref} ({}) VALUES ({})",
            cols.join(", "),
            placeholders.join(", ")
        );
        return Ok((sql, params));
    }

    let mut sql = if change.delete {
        format!("DELETE FROM {table_ref} WHERE ")
    } else {
        if change.edits.is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "row update requires at least one column edit",
            ));
        }
        let mut seen_edit_cols: HashSet<String> = HashSet::with_capacity(change.edits.len());
        let mut sets = Vec::with_capacity(change.edits.len() + 1);
        for edit in &change.edits {
            let norm = edit.column.to_ascii_lowercase();
            if !seen_edit_cols.insert(norm) {
                return Err(ApiError::new(
                    ErrorCode::InvalidRequest,
                    format!(
                        "duplicate edit target column '{}' (case-insensitive) is forbidden",
                        edit.column
                    ),
                ));
            }
            ensure_writable_envelope_v2(&edit.value).map_err(ApiError::from)?;
            let col = quote_ident_for_engine(engine, &edit.column)?;
            let ph = next_placeholder(edit.value.clone());
            sets.push(format!("{col} = {ph}"));
        }

        // P0-A / R2-02 invariant: when a version_column is used for optimistic concurrency,
        // the SAME UPDATE statement MUST advance the version column strictly and canonically.
        // For integer version columns, explicit edits MUST also be Int64/UInt64 with strictly
        // greater parsed value (rejecting e.g. Text("1") SQLite affinity coercion bypasses!).
        if let (Some(vcol), Some(vval)) = (&change.version_column, &change.expected_version) {
            if let Some(explicit_ver_edit) = change
                .edits
                .iter()
                .find(|e| e.column.eq_ignore_ascii_case(vcol))
            {
                validate_explicit_version_advance(vcol, vval, &explicit_ver_edit.value)?;
            } else {
                match vval {
                    ValueEnvelopeV2::Int64 { .. } | ValueEnvelopeV2::UInt64 { .. } => {
                        let q_vcol = quote_ident_for_engine(engine, vcol)?;
                        sets.push(format!("{q_vcol} = {q_vcol} + 1"));
                    }
                    _ => {
                        return Err(ApiError::new(
                            ErrorCode::InvalidRequest,
                            format!(
                                "non-integer version column '{vcol}' requires an explicit updated version value in edits"
                            ),
                        ));
                    }
                }
            }
        }

        format!("UPDATE {table_ref} SET {} WHERE ", sets.join(", "))
    };

    let mut predicates: Vec<String> = Vec::new();
    for kv in &change.primary_key {
        let col = quote_ident_for_engine(engine, &kv.column)?;
        if matches!(kv.value, ValueEnvelopeV2::Null { .. }) {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                format!("primary key column '{}' cannot be NULL", kv.column),
            ));
        }
        let ph = next_placeholder(kv.value.clone());
        predicates.push(format!("{col} = {ph}"));
    }

    if let (Some(vcol), Some(vval)) = (&change.version_column, &change.expected_version) {
        let col = quote_ident_for_engine(engine, vcol)?;
        if matches!(vval, ValueEnvelopeV2::Null { .. }) {
            predicates.push(format!("{col} IS NULL"));
        } else {
            let ph = next_placeholder(vval.clone());
            predicates.push(format!("{col} = {ph}"));
        }
    } else {
        if change.expected_values.is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "optimistic concurrency requires either expected_version or expected_values",
            ));
        }
        for ev in &change.expected_values {
            let col = quote_ident_for_engine(engine, &ev.column)?;
            if matches!(ev.value, ValueEnvelopeV2::Null { .. }) {
                predicates.push(format!("{col} IS NULL"));
            } else {
                let ph = next_placeholder(ev.value.clone());
                predicates.push(format!("{col} = {ph}"));
            }
        }
    }

    sql.push_str(&predicates.join(" AND "));
    Ok((sql, params))
}

/// Enforces strict type-safe, canonical version advancement (P0-A):
/// - Integer `expected_version` (`Int64`/`UInt64`) rejects ANY non-integer edit (such as `Text("1")`
///   which SQLite `INTEGER` affinity would coerce back to `1`) and requires `new_int > expected_int`.
/// - Non-integer `expected_version` requires same-variant canonical inequality (never NULL).
fn validate_explicit_version_advance(
    vcol: &str,
    expected: &ValueEnvelopeV2,
    next: &ValueEnvelopeV2,
) -> Result<(), ApiError> {
    if matches!(next, ValueEnvelopeV2::Null { .. }) {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            format!("optimistic version edit on '{vcol}' cannot set NULL"),
        ));
    }
    match expected {
        ValueEnvelopeV2::Int64 { text: exp_txt, .. }
        | ValueEnvelopeV2::UInt64 { text: exp_txt } => {
            let exp_num: i128 = exp_txt.trim().parse().map_err(|_| {
                ApiError::new(
                    ErrorCode::InvalidRequest,
                    format!("invalid integer expected_version on '{vcol}'"),
                )
            })?;
            let next_txt = match next {
                ValueEnvelopeV2::Int64 { text, .. } | ValueEnvelopeV2::UInt64 { text } => text,
                _ => {
                    return Err(ApiError::new(
                        ErrorCode::InvalidRequest,
                        format!(
                            "integer version column '{vcol}' rejects non-integer explicit edit (use Int64/UInt64 or omit to auto-increment)"
                        ),
                    ));
                }
            };
            let next_num: i128 = next_txt.trim().parse().map_err(|_| {
                ApiError::new(
                    ErrorCode::InvalidRequest,
                    format!("invalid integer version edit on '{vcol}'"),
                )
            })?;
            if next_num <= exp_num {
                return Err(ApiError::new(
                    ErrorCode::InvalidRequest,
                    format!(
                        "optimistic version edit on '{vcol}' must strictly advance ({next_num} <= {exp_num})"
                    ),
                ));
            }
            Ok(())
        }
        ValueEnvelopeV2::Text { text: exp_txt } => match next {
            ValueEnvelopeV2::Text { text: next_txt } if next_txt.trim() != exp_txt.trim() => Ok(()),
            _ => Err(ApiError::new(
                ErrorCode::InvalidRequest,
                format!("text version column '{vcol}' must advance to a distinct Text value"),
            )),
        },
        ValueEnvelopeV2::Uuid { text: exp_txt } => match next {
            ValueEnvelopeV2::Uuid { text: next_txt } if !next_txt.eq_ignore_ascii_case(exp_txt) => {
                Ok(())
            }
            _ => Err(ApiError::new(
                ErrorCode::InvalidRequest,
                format!("uuid version column '{vcol}' must advance to a distinct Uuid value"),
            )),
        },
        ValueEnvelopeV2::Timestamp { text: exp_txt, .. } => match next {
            ValueEnvelopeV2::Timestamp { text: next_txt, .. } if next_txt != exp_txt => Ok(()),
            _ => Err(ApiError::new(
                ErrorCode::InvalidRequest,
                format!(
                    "timestamp version column '{vcol}' must advance to a distinct Timestamp value"
                ),
            )),
        },
        other => {
            if std::mem::discriminant(other) != std::mem::discriminant(next) || other == next {
                return Err(ApiError::new(
                    ErrorCode::InvalidRequest,
                    format!(
                        "optimistic version edit on '{vcol}' must preserve type and advance beyond expected_version"
                    ),
                ));
            }
            Ok(())
        }
    }
}

/// Validates composite primary key completeness, capability (always enforced), audit intent,
/// and executes staged row mutations with strict optimistic locking.
pub fn execute_grid_commit(
    window_label: &str,
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    backend: &dyn GridTxBackend,
    request: GridCommitRequest,
) -> Result<CommitResult, ApiError> {
    execute_grid_commit_with_policy(
        window_label,
        true,
        capabilities,
        audit_sink,
        backend,
        request,
    )
}

/// Policy-aware grid commit executor:
/// - `require_capability = true` (ALL PROD connections and read-only DEV/STAGING connections):
///   enforces verified `WriteCapability` (`grid_write: true`) at the execution boundary.
/// - `require_capability = false` (explicitly writable non-PROD DEV/STAGING connections):
///   permits direct commits while STILL enforcing authoritative PK verification, SAVEPOINT
///   isolation, strict version advancement, and ChaCha20-Poly1305 AEAD audit logging.
pub fn execute_grid_commit_with_policy(
    window_label: &str,
    require_capability: bool,
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    backend: &dyn GridTxBackend,
    request: GridCommitRequest,
) -> Result<CommitResult, ApiError> {
    if request.changes.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "grid commit requires at least one row change",
        ));
    }
    let has_non_insert = request.changes.iter().any(|c| !c.insert);
    if has_non_insert && request.primary_key_columns.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "grid commit requires explicit primary_key_columns (edits/deletes disabled without primary key)",
        ));
    }

    // 1. Re-verify WriteCapability when connection is read-only / PROD
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    if require_capability {
        let required_scope = CapabilityScope {
            grid_write: true,
            ..Default::default()
        };
        capabilities
            .verify_token(
                &request.write_capability,
                &lease,
                &request.owner_id,
                window_label,
                required_scope,
            )
            .map_err(ApiError::from)?;
    }

    // 2. Validate composite primary key completeness & precision_unknown guards before opening tx
    let required_pks: HashSet<&str> = request
        .primary_key_columns
        .iter()
        .map(String::as_str)
        .collect();
    for (idx, change) in request.changes.iter().enumerate() {
        if !change.insert {
            let provided_pks: HashSet<&str> = change
                .primary_key
                .iter()
                .map(|kv| kv.column.as_str())
                .collect();
            if provided_pks != required_pks {
                return Err(ApiError::new(
                    ErrorCode::InvalidRequest,
                    format!("row change #{idx} has incomplete or mismatched composite primary key"),
                ));
            }
        }
        // Validate optimistic SQL generation & precision_unknown bounds up-front
        let _ = build_optimistic_row_sql(&request.table, change)?;
    }

    // 3. Record AEAD-sealed `pending` audit intent BEFORE opening the DB transaction
    let audit_id = Uuid::new_v4().to_string();
    let intent_bytes = serde_json::to_vec(&request.changes)
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let request_hash = hash_audit_field(&String::from_utf8_lossy(&intent_bytes));
    let before_sealed = audit_sink
        .seal_payload(&intent_bytes)
        .map_err(ApiError::from)?;
    audit_sink
        .append(AuditRecordInput {
            audit_id: audit_id.clone(),
            conn_id: request.conn_id.clone(),
            generation: request.generation,
            owner_id_hash: hash_audit_field(&request.owner_id),
            action: AuditAction::GridCommit,
            request_hash,
            target: Some(request.table.clone()),
            before: Some(before_sealed),
            after: None,
            metadata: serde_json::json!({
                "rowCount": request.changes.len(),
                "atomic": request.atomic,
            }),
            status: AuditStatus::Pending,
        })
        .map_err(ApiError::from)?;
    audit_sink.flush().map_err(ApiError::from)?;

    // 4. Execute inside transaction with authoritative live PK verification & per-row conflict tracking
    let mut tx = match backend.begin_tx(&lease) {
        Ok(tx) => tx,
        Err(err) => {
            let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, None);
            return Err(err);
        }
    };
    if has_non_insert {
        if let Err(err) = tx.verify_primary_key(&request.table, &request.primary_key_columns) {
            let _ = tx.rollback();
            let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, None);
            return Err(err);
        }
    }
    let mut committed = 0usize;
    let mut conflicts = Vec::new();

    for change in &request.changes {
        match tx.apply_row(&request.table, change) {
            Ok(RowApplyOutcome::Applied) => committed += 1,
            Ok(RowApplyOutcome::Conflict(conflict)) => conflicts.push(conflict),
            Err(err) => {
                let _ = tx.rollback();
                let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, None);
                return Err(err);
            }
        }
    }

    if !conflicts.is_empty() && request.atomic {
        tx.rollback()?;
        audit_sink
            .update_status(&audit_id, AuditStatus::Failed, None)
            .map_err(ApiError::from)?;
        audit_sink.flush().map_err(ApiError::from)?;
        return Ok(CommitResult {
            audit_id,
            committed: 0,
            conflicts,
        });
    }

    if let Err(err) = tx.commit() {
        let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, None);
        return Err(err);
    }

    let after_bytes = serde_json::to_vec(&serde_json::json!({
        "committed": committed,
        "conflictCount": conflicts.len(),
        "appliedEdits": request.changes.iter().map(|c| &c.edits).collect::<Vec<_>>(),
    }))
    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let after_sealed = audit_sink
        .seal_payload(&after_bytes)
        .map_err(ApiError::from)?;
    audit_sink
        .update_status(&audit_id, AuditStatus::Committed, Some(after_sealed))
        .map_err(ApiError::from)?;
    audit_sink.flush().map_err(ApiError::from)?;

    Ok(CommitResult {
        audit_id,
        committed,
        conflicts,
    })
}

type RowMap = BTreeMap<String, ValueEnvelopeV2>;
type TableRows = BTreeMap<String, RowMap>;

/// Pure in-memory transactional table backend for deterministic optimistic-locking concurrency tests.
#[derive(Default)]
pub struct InMemoryGridBackend {
    tables: Mutex<BTreeMap<String, TableRows>>,
}

impl InMemoryGridBackend {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn seed_row(&self, table: &str, pk_key: &str, cols: BTreeMap<String, ValueEnvelopeV2>) {
        self.tables
            .lock()
            .unwrap()
            .entry(table.to_string())
            .or_default()
            .insert(pk_key.to_string(), cols);
    }

    pub fn get_row(&self, table: &str, pk_key: &str) -> Option<BTreeMap<String, ValueEnvelopeV2>> {
        self.tables
            .lock()
            .unwrap()
            .get(table)
            .and_then(|t| t.get(pk_key))
            .cloned()
    }
}

fn canonical_pk_key(pks: &[KeyValue]) -> String {
    let mut parts: Vec<String> = pks
        .iter()
        .map(|kv| {
            format!(
                "{}={}",
                kv.column,
                serde_json::to_string(&kv.value).unwrap_or_default()
            )
        })
        .collect();
    parts.sort();
    parts.join("|")
}

/// Arc-backed in-memory transactional backend implementing `GridTxBackend` cleanly with `'static` sessions.
#[derive(Clone, Default)]
pub struct ArcInMemoryGridBackend {
    inner: std::sync::Arc<InMemoryGridBackend>,
}

impl ArcInMemoryGridBackend {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn seed_row(&self, table: &str, pk_key: &str, cols: BTreeMap<String, ValueEnvelopeV2>) {
        self.inner.seed_row(table, pk_key, cols);
    }

    pub fn get_row(&self, table: &str, pk_key: &str) -> Option<BTreeMap<String, ValueEnvelopeV2>> {
        self.inner.get_row(table, pk_key)
    }
}

struct ArcInMemoryTxSession {
    inner: std::sync::Arc<InMemoryGridBackend>,
    staged: BTreeMap<String, TableRows>,
    applied_ops: Vec<(QualifiedName, RowChange)>,
}

impl GridTxBackend for ArcInMemoryGridBackend {
    fn begin_tx(&self, _lease: &ConnectionLease) -> Result<Box<dyn GridTxSession>, ApiError> {
        let staged = self.inner.tables.lock().unwrap().clone();
        Ok(Box::new(ArcInMemoryTxSession {
            inner: std::sync::Arc::clone(&self.inner),
            staged,
            applied_ops: Vec::new(),
        }))
    }
}

fn apply_change_to_tables(
    tables: &mut BTreeMap<String, TableRows>,
    table: &QualifiedName,
    change: &RowChange,
) -> RowApplyOutcome {
    let tbl_key = match &table.schema {
        Some(s) => format!("{s}.{}", table.name),
        None => table.name.clone(),
    };
    let pk_key = canonical_pk_key(&change.primary_key);

    let tbl = tables.entry(tbl_key).or_default();

    if change.insert {
        let mut row = RowMap::new();
        for edit in &change.edits {
            row.insert(edit.column.clone(), edit.value.clone());
        }
        let key = if change.primary_key.is_empty() {
            format!("__insert_{}", tbl.len() + 1)
        } else {
            pk_key
        };
        if tbl.contains_key(&key) {
            return RowApplyOutcome::Conflict(RowConflict {
                primary_key: change.primary_key.clone(),
                reason: ConflictReason::DuplicateKey,
                current_values: None,
            });
        }
        tbl.insert(key, row);
        return RowApplyOutcome::Applied;
    }
    let Some(existing) = tbl.get(&pk_key).cloned() else {
        return RowApplyOutcome::Conflict(RowConflict {
            primary_key: change.primary_key.clone(),
            reason: ConflictReason::RowDeleted,
            current_values: None,
        });
    };

    // Check version column first when present
    if let (Some(vcol), Some(expected_ver)) = (&change.version_column, &change.expected_version) {
        if existing.get(vcol) != Some(expected_ver) {
            return RowApplyOutcome::Conflict(RowConflict {
                primary_key: change.primary_key.clone(),
                reason: ConflictReason::VersionMismatch,
                current_values: Some(existing.values().cloned().collect()),
            });
        }
    } else {
        // Check ALL expected original values
        for ev in &change.expected_values {
            if existing.get(&ev.column) != Some(&ev.value) {
                return RowApplyOutcome::Conflict(RowConflict {
                    primary_key: change.primary_key.clone(),
                    reason: ConflictReason::ValueChanged,
                    current_values: Some(existing.values().cloned().collect()),
                });
            }
        }
    }

    if change.delete {
        tbl.remove(&pk_key);
    } else {
        let mut updated = existing;
        for edit in &change.edits {
            updated.insert(edit.column.clone(), edit.value.clone());
        }
        // Mirror backend auto-increment of integer version_column if not explicitly edited
        if let (Some(vcol), Some(expected_ver)) = (&change.version_column, &change.expected_version)
        {
            let explicitly_edited = change
                .edits
                .iter()
                .any(|e| e.column.eq_ignore_ascii_case(vcol));
            if !explicitly_edited {
                match expected_ver {
                    ValueEnvelopeV2::Int64 { text, signed } => {
                        if let Ok(n) = text.parse::<i64>() {
                            updated.insert(
                                vcol.clone(),
                                ValueEnvelopeV2::Int64 {
                                    text: n.saturating_add(1).to_string(),
                                    signed: *signed,
                                },
                            );
                        }
                    }
                    ValueEnvelopeV2::UInt64 { text } => {
                        if let Ok(n) = text.parse::<u64>() {
                            updated.insert(
                                vcol.clone(),
                                ValueEnvelopeV2::UInt64 {
                                    text: n.saturating_add(1).to_string(),
                                },
                            );
                        }
                    }
                    _ => {}
                }
            }
        }
        tbl.insert(pk_key, updated);
    }

    RowApplyOutcome::Applied
}

impl GridTxSession for ArcInMemoryTxSession {
    fn apply_row(
        &mut self,
        table: &QualifiedName,
        change: &RowChange,
    ) -> Result<RowApplyOutcome, ApiError> {
        let outcome = apply_change_to_tables(&mut self.staged, table, change);
        if matches!(outcome, RowApplyOutcome::Applied) {
            self.applied_ops.push((table.clone(), change.clone()));
        }
        Ok(outcome)
    }

    fn commit(self: Box<Self>) -> Result<(), ApiError> {
        // Re-validate and replay every applied operation against the LIVE table state
        // atomically under the mutex so two overlapping transactions NEVER lose updates!
        let mut live = self.inner.tables.lock().unwrap();
        let mut next_live = live.clone();
        for (table, change) in &self.applied_ops {
            if let RowApplyOutcome::Conflict(conflict) =
                apply_change_to_tables(&mut next_live, table, change)
            {
                return Err(ApiError::new(
                    ErrorCode::Conflict,
                    format!(
                        "concurrent transaction modified target row before commit ({:?})",
                        conflict.reason
                    ),
                ));
            }
        }
        *live = next_live;
        Ok(())
    }

    fn rollback(self: Box<Self>) -> Result<(), ApiError> {
        // Dropping staged map leaves live tables untouched (atomic rollback)
        Ok(())
    }
}

/// Real SQLite transactional backend executing parameterized optimistic-lock SQL
/// (`BEGIN IMMEDIATE` / `UPDATE ... WHERE pk=? AND version=?` / `COMMIT` / `ROLLBACK`).
#[derive(Clone)]
pub struct SqliteGridTxBackend {
    db_path: PathBuf,
}

impl SqliteGridTxBackend {
    pub fn new(db_path: impl Into<PathBuf>) -> Self {
        Self {
            db_path: db_path.into(),
        }
    }
}

struct SqliteGridTxSession {
    conn: Connection,
    finished: bool,
}

impl Drop for SqliteGridTxSession {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.conn.execute_batch("ROLLBACK");
        }
    }
}

fn envelope_to_sqlite_param(val: &ValueEnvelopeV2) -> Result<SqliteValue, ApiError> {
    match val {
        ValueEnvelopeV2::Null { .. } => Ok(SqliteValue::Null),
        ValueEnvelopeV2::Int64 { text, .. } => {
            let n = text.parse::<i64>().map_err(|_| {
                ApiError::new(
                    ErrorCode::TypeRange,
                    format!("invalid int64 parameter '{text}'"),
                )
            })?;
            Ok(SqliteValue::Integer(n))
        }
        ValueEnvelopeV2::UInt64 { text } => {
            if let Ok(n) = text.parse::<i64>() {
                Ok(SqliteValue::Integer(n))
            } else {
                Ok(SqliteValue::Text(text.clone()))
            }
        }
        ValueEnvelopeV2::Decimal { text, .. }
        | ValueEnvelopeV2::Text { text }
        | ValueEnvelopeV2::Uuid { text }
        | ValueEnvelopeV2::Timestamp { text, .. }
        | ValueEnvelopeV2::Json { text, .. } => Ok(SqliteValue::Text(text.clone())),
        ValueEnvelopeV2::Float64 {
            text,
            precision_unknown,
            ..
        } => {
            if *precision_unknown {
                return Err(ApiError::new(
                    ErrorCode::PrecisionLoss,
                    "refusing to bind precision_unknown float64 value",
                ));
            }
            let f = text.parse::<f64>().map_err(|_| {
                ApiError::new(
                    ErrorCode::TypeRange,
                    format!("invalid float64 parameter '{text}'"),
                )
            })?;
            Ok(SqliteValue::Real(f))
        }
        ValueEnvelopeV2::Blob {
            byte_len,
            preview_hex,
            truncated,
        } => {
            if *truncated || (preview_hex.len() / 2) as u64 != *byte_len {
                return Err(ApiError::new(
                    ErrorCode::PrecisionLoss,
                    "refusing to write truncated BLOB preview",
                ));
            }
            let mut bytes = Vec::with_capacity(*byte_len as usize);
            let raw = preview_hex.as_bytes();
            let mut i = 0;
            while i + 1 < raw.len() {
                let hex_pair = std::str::from_utf8(&raw[i..i + 2]).map_err(|_| {
                    ApiError::new(ErrorCode::InvalidRequest, "invalid hex blob payload")
                })?;
                let b = u8::from_str_radix(hex_pair, 16).map_err(|_| {
                    ApiError::new(ErrorCode::InvalidRequest, "invalid hex blob payload")
                })?;
                bytes.push(b);
                i += 2;
            }
            Ok(SqliteValue::Blob(bytes))
        }
    }
}

impl GridTxBackend for SqliteGridTxBackend {
    fn begin_tx(&self, _lease: &ConnectionLease) -> Result<Box<dyn GridTxSession>, ApiError> {
        let conn = Connection::open(&self.db_path).map_err(|e| {
            ApiError::new(
                ErrorCode::ConnectionFailed,
                format!("failed to open SQLite DB for grid tx: {e}"),
            )
        })?;
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
        conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| {
            ApiError::new(
                ErrorCode::Internal,
                format!("failed to begin SQLite immediate transaction: {e}"),
            )
        })?;
        Ok(Box::new(SqliteGridTxSession {
            conn,
            finished: false,
        }))
    }
}

impl GridTxSession for SqliteGridTxSession {
    fn verify_primary_key(
        &mut self,
        table: &QualifiedName,
        pk_columns: &[String],
    ) -> Result<(), ApiError> {
        let pragma = match &table.schema {
            Some(s) => format!(
                "PRAGMA {}.table_info({})",
                quote_ident_for_engine(EngineKind::Sqlite, s)?,
                quote_ident_for_engine(EngineKind::Sqlite, &table.name)?
            ),
            None => format!(
                "PRAGMA table_info({})",
                quote_ident_for_engine(EngineKind::Sqlite, &table.name)?
            ),
        };
        let mut stmt = self.conn.prepare(&pragma).map_err(|e| {
            ApiError::new(
                ErrorCode::InvalidRequest,
                format!("failed to inspect SQLite table primary key: {e}"),
            )
        })?;
        let actual_pks: HashSet<String> = stmt
            .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, i64>(5)?)))
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?
            .filter_map(Result::ok)
            .filter(|(_, pk_ord)| *pk_ord > 0)
            .map(|(col_name, _)| col_name.to_ascii_lowercase())
            .collect();

        if actual_pks.is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                format!(
                    "table '{}' does not exist or has no primary key; grid edits disabled",
                    table.name
                ),
            ));
        }

        let requested_pks: HashSet<String> =
            pk_columns.iter().map(|c| c.to_ascii_lowercase()).collect();
        if actual_pks != requested_pks {
            return Err(ApiError::new(
                ErrorCode::Conflict,
                format!(
                    "stale or incomplete primary_key_columns for table '{}' (live schema PK mismatch)",
                    table.name
                ),
            ));
        }
        Ok(())
    }

    fn apply_row(
        &mut self,
        table: &QualifiedName,
        change: &RowChange,
    ) -> Result<RowApplyOutcome, ApiError> {
        let table_ref = match &table.schema {
            Some(s) => format!(
                "{}.{}",
                quote_ident_for_engine(EngineKind::Sqlite, s)?,
                quote_ident_for_engine(EngineKind::Sqlite, &table.name)?
            ),
            None => quote_ident_for_engine(EngineKind::Sqlite, &table.name)?,
        };

        // R4-01: Inspect live SQLite column type & stored value BEFORE building/executing UPDATE
        // so client-supplied Text("1") / Text("01") can NEVER bypass integer affinity rules!
        let mut pre_version_value: Option<SqliteValue> = None;
        if !change.delete && !change.insert {
            if let (Some(vcol), Some(expected_ver)) =
                (&change.version_column, &change.expected_version)
            {
                let pragma = match &table.schema {
                    Some(s) => format!(
                        "PRAGMA {}.table_info({})",
                        quote_ident_for_engine(EngineKind::Sqlite, s)?,
                        quote_ident_for_engine(EngineKind::Sqlite, &table.name)?
                    ),
                    None => format!(
                        "PRAGMA table_info({})",
                        quote_ident_for_engine(EngineKind::Sqlite, &table.name)?
                    ),
                };
                let mut tstmt = self
                    .conn
                    .prepare(&pragma)
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
                let vcol_decl: Option<String> = tstmt
                    .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?
                    .filter_map(Result::ok)
                    .find(|(cname, _)| cname.eq_ignore_ascii_case(vcol))
                    .map(|(_, dtype)| dtype);

                let decl_is_integer = vcol_decl
                    .as_deref()
                    .map(|d| d.to_ascii_uppercase().contains("INT"))
                    .unwrap_or(false);

                let mut pk_preds = Vec::with_capacity(change.primary_key.len());
                let mut pk_params = Vec::with_capacity(change.primary_key.len());
                for kv in &change.primary_key {
                    pk_preds.push(format!(
                        "{} = ?",
                        quote_ident_for_engine(EngineKind::Sqlite, &kv.column)?
                    ));
                    pk_params.push(envelope_to_sqlite_param(&kv.value)?);
                }
                let q_vcol = quote_ident_for_engine(EngineKind::Sqlite, vcol)?;
                let sel_ver_sql = format!(
                    "SELECT {q_vcol} FROM {table_ref} WHERE {} LIMIT 1",
                    pk_preds.join(" AND ")
                );
                let live_ver: Option<SqliteValue> = self
                    .conn
                    .query_row(
                        &sel_ver_sql,
                        rusqlite::params_from_iter(pk_params.iter()),
                        |r| r.get::<_, SqliteValue>(0),
                    )
                    .ok();

                let stored_is_integer = matches!(live_ver, Some(SqliteValue::Integer(_)));
                if (decl_is_integer || stored_is_integer)
                    && !matches!(
                        expected_ver,
                        ValueEnvelopeV2::Int64 { .. } | ValueEnvelopeV2::UInt64 { .. }
                    )
                {
                    return Err(ApiError::new(
                        ErrorCode::InvalidRequest,
                        format!(
                            "integer version column '{vcol}' requires Int64/UInt64 expected_version (rejected non-integer variant)"
                        ),
                    ));
                }
                pre_version_value = live_ver;
            }
        }

        let (sql, envelopes) =
            build_optimistic_row_sql_for_engine(EngineKind::Sqlite, table, change)?;
        let params: Result<Vec<SqliteValue>, ApiError> =
            envelopes.iter().map(envelope_to_sqlite_param).collect();
        let params = params?;

        // Isolate EVERY row mutation in a SAVEPOINT so `affected > 1` or failed version advance
        // is ALWAYS rolled back immediately and can NEVER be committed (even when `atomic = false`)!
        self.conn
            .execute_batch("SAVEPOINT rivet_grid_row")
            .map_err(|e| {
                ApiError::new(
                    ErrorCode::Internal,
                    format!("failed to create row savepoint: {e}"),
                )
            })?;

        let affected = match self
            .conn
            .execute(&sql, rusqlite::params_from_iter(params.iter()))
        {
            Ok(n) => n,
            Err(e) => {
                let _ = self.conn.execute_batch(
                    "ROLLBACK TO SAVEPOINT rivet_grid_row; RELEASE SAVEPOINT rivet_grid_row",
                );
                let msg = e.to_string();
                if change.insert && (msg.contains("UNIQUE") || msg.contains("PRIMARY KEY")) {
                    return Ok(RowApplyOutcome::Conflict(RowConflict {
                        primary_key: change.primary_key.clone(),
                        reason: ConflictReason::DuplicateKey,
                        current_values: None,
                    }));
                }
                if change.insert && msg.contains("constraint") {
                    return Ok(RowApplyOutcome::Conflict(RowConflict {
                        primary_key: change.primary_key.clone(),
                        reason: ConflictReason::ConstraintViolation,
                        current_values: None,
                    }));
                }
                return Err(ApiError::new(
                    ErrorCode::Internal,
                    format!("SQLite grid mutation failed: {msg}"),
                ));
            }
        };

        if affected == 1 {
            // R4-01 post-UPDATE storage proof BEFORE releasing SAVEPOINT:
            // Confirm SQLite's actual stored version value genuinely advanced!
            if !change.delete && !change.insert {
                if let (Some(vcol), Some(before_val)) = (&change.version_column, &pre_version_value)
                {
                    let mut post_pk_preds = Vec::with_capacity(change.primary_key.len());
                    let mut post_pk_params = Vec::with_capacity(change.primary_key.len());
                    for kv in &change.primary_key {
                        let effective_val = change
                            .edits
                            .iter()
                            .find(|e| e.column.eq_ignore_ascii_case(&kv.column))
                            .map(|e| &e.value)
                            .unwrap_or(&kv.value);
                        post_pk_preds.push(format!(
                            "{} = ?",
                            quote_ident_for_engine(EngineKind::Sqlite, &kv.column)?
                        ));
                        post_pk_params.push(envelope_to_sqlite_param(effective_val)?);
                    }
                    let q_vcol = quote_ident_for_engine(EngineKind::Sqlite, vcol)?;
                    let post_sql = format!(
                        "SELECT {q_vcol} FROM {table_ref} WHERE {} LIMIT 1",
                        post_pk_preds.join(" AND ")
                    );
                    let after_val: SqliteValue = self
                        .conn
                        .query_row(
                            &post_sql,
                            rusqlite::params_from_iter(post_pk_params.iter()),
                            |r| r.get::<_, SqliteValue>(0),
                        )
                        .map_err(|e| {
                            let _ = self.conn.execute_batch(
                                "ROLLBACK TO SAVEPOINT rivet_grid_row; RELEASE SAVEPOINT rivet_grid_row",
                            );
                            ApiError::new(
                                ErrorCode::Internal,
                                format!("failed to verify post-update version column '{vcol}': {e}"),
                            )
                        })?;

                    let advanced = match (before_val, &after_val) {
                        (SqliteValue::Integer(b), SqliteValue::Integer(a)) => a > b,
                        (SqliteValue::Integer(_), _) => false,
                        (b, a) => !matches!(a, SqliteValue::Null) && a != b,
                    };
                    if !advanced {
                        let _ = self.conn.execute_batch(
                            "ROLLBACK TO SAVEPOINT rivet_grid_row; RELEASE SAVEPOINT rivet_grid_row",
                        );
                        return Err(ApiError::new(
                            ErrorCode::InvalidRequest,
                            format!(
                                "version column '{vcol}' failed to advance in SQLite storage; rolled back savepoint"
                            ),
                        ));
                    }
                }
            }

            self.conn
                .execute_batch("RELEASE SAVEPOINT rivet_grid_row")
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            return Ok(RowApplyOutcome::Applied);
        }

        if affected > 1 {
            let _ = self.conn.execute_batch(
                "ROLLBACK TO SAVEPOINT rivet_grid_row; RELEASE SAVEPOINT rivet_grid_row",
            );
            return Err(ApiError::new(
                ErrorCode::Conflict,
                format!(
                    "optimistic grid mutation matched {affected} rows (expected 1); rolled back savepoint to prevent multi-row corruption"
                ),
            ));
        }

        // affected == 0: release clean savepoint and classify conflict
        self.conn
            .execute_batch("RELEASE SAVEPOINT rivet_grid_row")
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;

        // 0 rows affected: inspect whether the row was deleted or modified concurrently
        let table_ref = match &table.schema {
            Some(s) => format!(
                "{}.{}",
                quote_ident_for_engine(EngineKind::Sqlite, s)?,
                quote_ident_for_engine(EngineKind::Sqlite, &table.name)?
            ),
            None => quote_ident_for_engine(EngineKind::Sqlite, &table.name)?,
        };
        let mut pk_preds = Vec::with_capacity(change.primary_key.len());
        let mut pk_params = Vec::with_capacity(change.primary_key.len());
        for kv in &change.primary_key {
            pk_preds.push(format!(
                "{} = ?",
                quote_ident_for_engine(EngineKind::Sqlite, &kv.column)?
            ));
            pk_params.push(envelope_to_sqlite_param(&kv.value)?);
        }
        let exists_sql = format!(
            "SELECT 1 FROM {table_ref} WHERE {} LIMIT 1",
            pk_preds.join(" AND ")
        );
        let row_exists = self
            .conn
            .query_row(
                &exists_sql,
                rusqlite::params_from_iter(pk_params.iter()),
                |_| Ok(true),
            )
            .unwrap_or(false);

        let reason = if !row_exists {
            ConflictReason::RowDeleted
        } else if change.version_column.is_some() {
            ConflictReason::VersionMismatch
        } else {
            ConflictReason::ValueChanged
        };

        Ok(RowApplyOutcome::Conflict(RowConflict {
            primary_key: change.primary_key.clone(),
            reason,
            current_values: None,
        }))
    }

    fn commit(mut self: Box<Self>) -> Result<(), ApiError> {
        self.conn.execute_batch("COMMIT").map_err(|e| {
            ApiError::new(
                ErrorCode::Internal,
                format!("SQLite grid tx commit failed: {e}"),
            )
        })?;
        self.finished = true;
        Ok(())
    }

    fn rollback(mut self: Box<Self>) -> Result<(), ApiError> {
        self.conn.execute_batch("ROLLBACK").map_err(|e| {
            ApiError::new(
                ErrorCode::Internal,
                format!("SQLite grid tx rollback failed: {e}"),
            )
        })?;
        self.finished = true;
        Ok(())
    }
}

fn bind_pg_param<'q>(
    query: sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments>,
    val: &'q ValueEnvelopeV2,
) -> Result<sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments>, ApiError> {
    match val {
        ValueEnvelopeV2::Null { .. } => Ok(query.bind(Option::<String>::None)),
        ValueEnvelopeV2::Int64 { text, .. } => {
            let n = text.parse::<i64>().map_err(|_| {
                ApiError::new(ErrorCode::TypeRange, format!("invalid int64 '{text}'"))
            })?;
            Ok(query.bind(n))
        }
        ValueEnvelopeV2::UInt64 { text } => {
            if let Ok(n) = text.parse::<i64>() {
                Ok(query.bind(n))
            } else {
                let dec: bigdecimal::BigDecimal = text.parse().map_err(|_| {
                    ApiError::new(ErrorCode::TypeRange, format!("invalid uint64 '{text}'"))
                })?;
                Ok(query.bind(dec))
            }
        }
        ValueEnvelopeV2::Decimal { text, .. } => {
            let dec: bigdecimal::BigDecimal = text.parse().map_err(|_| {
                ApiError::new(ErrorCode::TypeRange, format!("invalid decimal '{text}'"))
            })?;
            Ok(query.bind(dec))
        }
        ValueEnvelopeV2::Float64 {
            text,
            precision_unknown,
            ..
        } => {
            if *precision_unknown {
                return Err(ApiError::new(
                    ErrorCode::PrecisionLoss,
                    "refusing to bind precision_unknown float64",
                ));
            }
            let f = text.parse::<f64>().map_err(|_| {
                ApiError::new(ErrorCode::TypeRange, format!("invalid float64 '{text}'"))
            })?;
            Ok(query.bind(f))
        }
        ValueEnvelopeV2::Text { text }
        | ValueEnvelopeV2::Uuid { text }
        | ValueEnvelopeV2::Timestamp { text, .. }
        | ValueEnvelopeV2::Json { text, .. } => Ok(query.bind(text.as_str())),
        ValueEnvelopeV2::Blob { .. } => Err(ApiError::new(
            ErrorCode::UnsupportedValue,
            "inline BLOB mutation is not supported in grid commit",
        )),
    }
}

fn bind_mysql_param<'q>(
    query: sqlx::query::Query<'q, sqlx::MySql, sqlx::mysql::MySqlArguments>,
    val: &'q ValueEnvelopeV2,
) -> Result<sqlx::query::Query<'q, sqlx::MySql, sqlx::mysql::MySqlArguments>, ApiError> {
    match val {
        ValueEnvelopeV2::Null { .. } => Ok(query.bind(Option::<String>::None)),
        ValueEnvelopeV2::Int64 { text, .. } => {
            let n = text.parse::<i64>().map_err(|_| {
                ApiError::new(ErrorCode::TypeRange, format!("invalid int64 '{text}'"))
            })?;
            Ok(query.bind(n))
        }
        ValueEnvelopeV2::UInt64 { text } => {
            let n = text.parse::<u64>().map_err(|_| {
                ApiError::new(ErrorCode::TypeRange, format!("invalid uint64 '{text}'"))
            })?;
            Ok(query.bind(n))
        }
        ValueEnvelopeV2::Decimal { text, .. }
        | ValueEnvelopeV2::Text { text }
        | ValueEnvelopeV2::Uuid { text }
        | ValueEnvelopeV2::Timestamp { text, .. }
        | ValueEnvelopeV2::Json { text, .. } => Ok(query.bind(text.as_str())),
        ValueEnvelopeV2::Float64 {
            text,
            precision_unknown,
            ..
        } => {
            if *precision_unknown {
                return Err(ApiError::new(
                    ErrorCode::PrecisionLoss,
                    "refusing to bind precision_unknown float64",
                ));
            }
            let f = text.parse::<f64>().map_err(|_| {
                ApiError::new(ErrorCode::TypeRange, format!("invalid float64 '{text}'"))
            })?;
            Ok(query.bind(f))
        }
        ValueEnvelopeV2::Blob { .. } => Err(ApiError::new(
            ErrorCode::UnsupportedValue,
            "inline BLOB mutation is not supported in grid commit",
        )),
    }
}

/// Async remote grid commit executor for PostgreSQL and MySQL with transactional `SAVEPOINT`
/// isolation, `WriteCapability` enforcement, and AEAD `SqliteAuditStore` logging.
pub async fn execute_remote_grid_commit(
    window_label: &str,
    engine: EngineKind,
    require_capability: bool,
    driver: &crate::drivers::EngineDriver,
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    request: GridCommitRequest,
) -> Result<CommitResult, ApiError> {
    if request.changes.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "grid commit requires at least one row change",
        ));
    }
    let has_non_insert = request.changes.iter().any(|c| !c.insert);
    if has_non_insert && request.primary_key_columns.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "grid commit requires explicit primary_key_columns for updates/deletes",
        ));
    }

    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    if require_capability {
        capabilities
            .verify_token(
                &request.write_capability,
                &lease,
                &request.owner_id,
                window_label,
                CapabilityScope {
                    grid_write: true,
                    ..Default::default()
                },
            )
            .map_err(ApiError::from)?;
    }

    let required_pks: HashSet<&str> = request
        .primary_key_columns
        .iter()
        .map(String::as_str)
        .collect();
    let mut compiled: Vec<(String, Vec<ValueEnvelopeV2>)> =
        Vec::with_capacity(request.changes.len());
    for (idx, change) in request.changes.iter().enumerate() {
        if !change.insert {
            let provided_pks: HashSet<&str> = change
                .primary_key
                .iter()
                .map(|kv| kv.column.as_str())
                .collect();
            if provided_pks != required_pks {
                return Err(ApiError::new(
                    ErrorCode::InvalidRequest,
                    format!("row change #{idx} has incomplete or mismatched composite primary key"),
                ));
            }
        }
        compiled.push(build_optimistic_row_sql_for_engine(
            engine,
            &request.table,
            change,
        )?);
    }

    let audit_id = Uuid::new_v4().to_string();
    let intent_bytes = serde_json::to_vec(&request.changes)
        .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let request_hash = hash_audit_field(&String::from_utf8_lossy(&intent_bytes));
    let before_sealed = audit_sink
        .seal_payload(&intent_bytes)
        .map_err(ApiError::from)?;
    audit_sink
        .append(AuditRecordInput {
            audit_id: audit_id.clone(),
            conn_id: request.conn_id.clone(),
            generation: request.generation,
            owner_id_hash: hash_audit_field(&request.owner_id),
            action: AuditAction::GridCommit,
            request_hash,
            target: Some(request.table.clone()),
            before: Some(before_sealed),
            after: None,
            metadata: serde_json::json!({
                "rowCount": request.changes.len(),
                "atomic": request.atomic,
                "engine": format!("{engine:?}"),
            }),
            status: AuditStatus::Pending,
        })
        .map_err(ApiError::from)?;
    audit_sink.flush().map_err(ApiError::from)?;

    let mut committed = 0usize;
    let mut conflicts: Vec<RowConflict> = Vec::new();

    let run_res: Result<(), ApiError> = match driver {
        crate::drivers::EngineDriver::Postgres(pg) => {
            let pool = pg.query_pool(&lease.conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("PostgreSQL pool closed for '{}'", lease.conn_id),
                )
            })?;
            let mut tx = pool
                .begin()
                .await
                .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
            for (change, (sql, params)) in request.changes.iter().zip(compiled.iter()) {
                sqlx::Executor::execute(&mut *tx, "SAVEPOINT rivet_grid_row")
                    .await
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
                let mut q = sqlx::query::<sqlx::Postgres>(sql);
                for p in params {
                    q = bind_pg_param(q, p)?;
                }
                match q.execute(&mut *tx).await {
                    Ok(done) if done.rows_affected() == 1 => {
                        sqlx::Executor::execute(&mut *tx, "RELEASE SAVEPOINT rivet_grid_row")
                            .await
                            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
                        committed += 1;
                    }
                    Ok(done) if done.rows_affected() > 1 => {
                        let _ = sqlx::Executor::execute(
                            &mut *tx,
                            "ROLLBACK TO SAVEPOINT rivet_grid_row",
                        )
                        .await;
                        let _ = tx.rollback().await;
                        return Err(ApiError::new(
                            ErrorCode::Conflict,
                            format!(
                                "optimistic grid mutation matched {} rows (expected 1); rolled back",
                                done.rows_affected()
                            ),
                        ));
                    }
                    Ok(_) => {
                        let _ =
                            sqlx::Executor::execute(&mut *tx, "RELEASE SAVEPOINT rivet_grid_row")
                                .await;
                        conflicts.push(RowConflict {
                            primary_key: change.primary_key.clone(),
                            reason: if change.version_column.is_some() {
                                ConflictReason::VersionMismatch
                            } else {
                                ConflictReason::ValueChanged
                            },
                            current_values: None,
                        });
                    }
                    Err(e) => {
                        let _ = sqlx::Executor::execute(
                            &mut *tx,
                            "ROLLBACK TO SAVEPOINT rivet_grid_row",
                        )
                        .await;
                        let msg = e.to_string();
                        if change.insert && msg.to_ascii_lowercase().contains("duplicate") {
                            conflicts.push(RowConflict {
                                primary_key: change.primary_key.clone(),
                                reason: ConflictReason::DuplicateKey,
                                current_values: None,
                            });
                        } else {
                            let _ = tx.rollback().await;
                            return Err(ApiError::new(
                                ErrorCode::Internal,
                                format!("PostgreSQL grid mutation failed: {msg}"),
                            ));
                        }
                    }
                }
            }
            if !conflicts.is_empty() && request.atomic {
                let _ = tx.rollback().await;
                committed = 0;
            } else {
                tx.commit()
                    .await
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            }
            Ok(())
        }
        crate::drivers::EngineDriver::Mysql(my) => {
            let pool = my.query_pool(&lease.conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("MySQL pool closed for '{}'", lease.conn_id),
                )
            })?;
            let mut tx = pool
                .begin()
                .await
                .map_err(|e| ApiError::new(ErrorCode::ConnectionFailed, e.to_string()))?;
            for (change, (sql, params)) in request.changes.iter().zip(compiled.iter()) {
                sqlx::Executor::execute(&mut *tx, "SAVEPOINT rivet_grid_row")
                    .await
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
                let mut q = sqlx::query::<sqlx::MySql>(sql);
                for p in params {
                    q = bind_mysql_param(q, p)?;
                }
                match q.execute(&mut *tx).await {
                    Ok(done) if done.rows_affected() == 1 => {
                        sqlx::Executor::execute(&mut *tx, "RELEASE SAVEPOINT rivet_grid_row")
                            .await
                            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
                        committed += 1;
                    }
                    Ok(done) if done.rows_affected() > 1 => {
                        let _ = sqlx::Executor::execute(
                            &mut *tx,
                            "ROLLBACK TO SAVEPOINT rivet_grid_row",
                        )
                        .await;
                        let _ = tx.rollback().await;
                        return Err(ApiError::new(
                            ErrorCode::Conflict,
                            format!(
                                "optimistic grid mutation matched {} rows (expected 1); rolled back",
                                done.rows_affected()
                            ),
                        ));
                    }
                    Ok(_) => {
                        let _ =
                            sqlx::Executor::execute(&mut *tx, "RELEASE SAVEPOINT rivet_grid_row")
                                .await;
                        conflicts.push(RowConflict {
                            primary_key: change.primary_key.clone(),
                            reason: if change.version_column.is_some() {
                                ConflictReason::VersionMismatch
                            } else {
                                ConflictReason::ValueChanged
                            },
                            current_values: None,
                        });
                    }
                    Err(e) => {
                        let _ = sqlx::Executor::execute(
                            &mut *tx,
                            "ROLLBACK TO SAVEPOINT rivet_grid_row",
                        )
                        .await;
                        let msg = e.to_string();
                        if change.insert && msg.to_ascii_lowercase().contains("duplicate") {
                            conflicts.push(RowConflict {
                                primary_key: change.primary_key.clone(),
                                reason: ConflictReason::DuplicateKey,
                                current_values: None,
                            });
                        } else {
                            let _ = tx.rollback().await;
                            return Err(ApiError::new(
                                ErrorCode::Internal,
                                format!("MySQL grid mutation failed: {msg}"),
                            ));
                        }
                    }
                }
            }
            if !conflicts.is_empty() && request.atomic {
                let _ = tx.rollback().await;
                committed = 0;
            } else {
                tx.commit()
                    .await
                    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
            }
            Ok(())
        }
        crate::drivers::EngineDriver::Sqlite(_) => unreachable!(),
    };

    if let Err(err) = run_res {
        let _ = audit_sink.update_status(&audit_id, AuditStatus::Failed, None);
        let _ = audit_sink.flush();
        return Err(err);
    }

    if !conflicts.is_empty() && request.atomic {
        audit_sink
            .update_status(&audit_id, AuditStatus::Failed, None)
            .map_err(ApiError::from)?;
        audit_sink.flush().map_err(ApiError::from)?;
        return Ok(CommitResult {
            audit_id,
            committed: 0,
            conflicts,
        });
    }

    let after_bytes = serde_json::to_vec(&serde_json::json!({
        "committed": committed,
        "conflictCount": conflicts.len(),
    }))
    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;
    let after_sealed = audit_sink
        .seal_payload(&after_bytes)
        .map_err(ApiError::from)?;
    audit_sink
        .update_status(&audit_id, AuditStatus::Committed, Some(after_sealed))
        .map_err(ApiError::from)?;
    audit_sink.flush().map_err(ApiError::from)?;

    Ok(CommitResult {
        audit_id,
        committed,
        conflicts,
    })
}

/// Tauri command wiring staged grid optimistic commits into real database transactions,
/// `CapabilityStore` verification, and ChaCha20-Poly1305 AEAD `SqliteAuditStore`
/// across SQLite, PostgreSQL, and MySQL.
#[tauri::command]
pub async fn grid_commit_tx(
    window: tauri::WebviewWindow,
    registry: tauri::State<'_, std::sync::Arc<crate::drivers::lease::ConnectionRegistry>>,
    capabilities: tauri::State<'_, std::sync::Arc<dyn CapabilityStore>>,
    audit_store: tauri::State<'_, std::sync::Arc<crate::storage::audit_store::SqliteAuditStore>>,
    request: GridCommitRequest,
) -> Result<CommitResult, ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let cfg = registry.get_config(&lease.conn_id)?;
    let driver = registry.driver_for_lease(&lease)?;
    match driver.as_ref() {
        crate::drivers::EngineDriver::Sqlite(_) => {
            let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
            let backend = SqliteGridTxBackend::new(db_path);
            execute_grid_commit_with_policy(
                window.label(),
                cfg.read_only,
                capabilities.as_ref(),
                audit_store.as_ref(),
                &backend,
                request,
            )
        }
        crate::drivers::EngineDriver::Postgres(_) | crate::drivers::EngineDriver::Mysql(_) => {
            execute_remote_grid_commit(
                window.label(),
                cfg.engine,
                cfg.read_only,
                driver.as_ref(),
                capabilities.as_ref(),
                audit_store.as_ref(),
                request,
            )
            .await
        }
    }
}
