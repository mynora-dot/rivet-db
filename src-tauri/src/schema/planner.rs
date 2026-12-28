use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::api::schema::{
    CheckConstraintDraft, ColumnDraft, IndexDraft, MigrationPlan, MigrationPlanRequest,
    MigrationWarning, PlannedStatement, SchemaDraft, WarningSeverity,
};
use crate::drivers::{group_foreign_keys, EngineKind};
use crate::schema::{mysql, postgres, sqlite};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// Plans a dialect-specific, fail-closed DDL migration or cross-engine report-only diff.
/// - Validates table name, unique column names, composite PK rules, indexes, unique/CHECK
///   constraints, safe default/check expressions, table options, and engine-specific constraints.
/// - Cross-engine drafts ALWAYS produce `executable = false` report-only plans with zero executable SQL.
/// - Destructive DROP statements are commented out by default and require explicit confirmation.
pub fn plan_ddl_migration(req: &MigrationPlanRequest) -> Result<MigrationPlan, ApiError> {
    let draft = &req.draft;
    validate_schema_draft(draft)?;

    let plan_id = Uuid::new_v4().to_string();
    let diff_summary = build_draft_diff_summary(draft);

    // Cross-engine comparison is strictly report-only (`executable = false`)
    if draft.source_engine != draft.target_engine {
        let mut warnings = vec![MigrationWarning {
            severity: WarningSeverity::Warning,
            code: "CROSS_ENGINE_REPORT_ONLY".into(),
            message: format!(
                "Cross-engine diff ({:?} -> {:?}) is report-only; automatic DDL execution is disabled",
                draft.source_engine, draft.target_engine
            ),
        }];

        let existing_names: HashSet<String> = draft
            .existing_columns
            .iter()
            .map(|c| c.name.to_ascii_lowercase())
            .collect();
        let desired_names: HashSet<String> = draft
            .desired_columns
            .iter()
            .map(|c| c.name.to_ascii_lowercase())
            .collect();

        for col in &draft.desired_columns {
            if !existing_names.contains(&col.name.to_ascii_lowercase()) {
                warnings.push(MigrationWarning {
                    severity: WarningSeverity::Info,
                    code: "DIFF_COLUMN_ADDED".into(),
                    message: format!("Target adds column '{}' ({})", col.name, col.data_type),
                });
            }
        }
        for col in &draft.existing_columns {
            if !desired_names.contains(&col.name.to_ascii_lowercase()) {
                warnings.push(MigrationWarning {
                    severity: WarningSeverity::Danger,
                    code: "DIFF_COLUMN_REMOVED".into(),
                    message: format!("Target drops column '{}'", col.name),
                });
            }
        }

        return Ok(MigrationPlan {
            plan_id,
            source_engine: draft.source_engine,
            target_engine: draft.target_engine,
            executable: false,
            dry_run: req.dry_run,
            conn_id: Some(req.conn_id.clone()),
            generation: Some(req.generation),
            schema_hash: None,
            ttl_seconds: 600,
            expires_at_epoch_ms: None,
            diff_summary,
            statements: Vec::new(),
            warnings,
        });
    }

    let (statements, warnings, executable) = match draft.target_engine {
        EngineKind::Postgres => postgres::plan_postgres_ddl(draft)?,
        EngineKind::Mysql => mysql::plan_mysql_ddl(draft)?,
        EngineKind::Sqlite => sqlite::plan_sqlite_ddl(draft)?,
    };

    Ok(MigrationPlan {
        plan_id,
        source_engine: draft.source_engine,
        target_engine: draft.target_engine,
        executable,
        dry_run: req.dry_run,
        conn_id: Some(req.conn_id.clone()),
        generation: Some(req.generation),
        schema_hash: None,
        ttl_seconds: 600,
        expires_at_epoch_ms: None,
        diff_summary,
        statements,
        warnings,
    })
}

fn contains_forbidden_sql_control(expr: &str) -> bool {
    expr.contains(';') || expr.contains("--") || expr.contains("/*") || expr.contains('\0')
}

fn is_safe_ascii_option(val: &str) -> bool {
    !val.is_empty()
        && val.len() <= 64
        && val
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
}

pub fn validate_schema_draft(draft: &SchemaDraft) -> Result<(), ApiError> {
    if draft.table.name.trim().is_empty() || draft.table.name.contains('\0') {
        return Err(ApiError::new(
            ErrorCode::MigrationInvalid,
            "table name must not be empty or contain NUL bytes",
        ));
    }
    if draft.desired_columns.is_empty() {
        return Err(ApiError::new(
            ErrorCode::MigrationInvalid,
            "schema draft must define at least one column",
        ));
    }

    let mut seen_cols = HashSet::new();
    let mut pk_count = 0usize;
    for col in &draft.desired_columns {
        validate_column_draft(draft.target_engine, col)?;
        if col.is_primary_key {
            pk_count += 1;
        }
        let key = col.name.to_ascii_lowercase();
        if !seen_cols.insert(key) {
            return Err(ApiError::new(
                ErrorCode::MigrationInvalid,
                format!("duplicate column name '{}'", col.name),
            ));
        }
    }

    // SQLite AUTOINCREMENT cannot be combined with a composite primary key
    if draft.target_engine == EngineKind::Sqlite
        && pk_count > 1
        && draft.desired_columns.iter().any(|c| c.auto_increment)
    {
        return Err(ApiError::new(
            ErrorCode::MigrationInvalid,
            "SQLite AUTOINCREMENT cannot be used with a composite primary key",
        ));
    }

    let mut seen_indexes = HashSet::new();
    for idx in &draft.desired_indexes {
        validate_index_draft(idx, &seen_cols)?;
        let key = idx.name.to_ascii_lowercase();
        if !seen_indexes.insert(key) {
            return Err(ApiError::new(
                ErrorCode::MigrationInvalid,
                format!("duplicate index name '{}'", idx.name),
            ));
        }
    }

    let mut seen_checks = HashSet::new();
    for chk in &draft.desired_checks {
        validate_check_draft(chk)?;
        let key = chk.name.to_ascii_lowercase();
        if !seen_checks.insert(key) {
            return Err(ApiError::new(
                ErrorCode::MigrationInvalid,
                format!("duplicate CHECK constraint name '{}'", chk.name),
            ));
        }
    }

    if let Some(ref charset) = draft.table_options.charset {
        if !charset.trim().is_empty() && !is_safe_ascii_option(charset.trim()) {
            return Err(ApiError::new(
                ErrorCode::MigrationInvalid,
                format!("invalid table charset '{}'", charset),
            ));
        }
    }
    if let Some(ref collation) = draft.table_options.collation {
        if !collation.trim().is_empty() && !is_safe_ascii_option(collation.trim()) {
            return Err(ApiError::new(
                ErrorCode::MigrationInvalid,
                format!("invalid table collation '{}'", collation),
            ));
        }
    }

    Ok(())
}

fn validate_column_draft(engine: EngineKind, col: &ColumnDraft) -> Result<(), ApiError> {
    if col.name.trim().is_empty() || col.name.contains('\0') {
        return Err(ApiError::new(
            ErrorCode::MigrationInvalid,
            "column name must not be empty or contain NUL bytes",
        ));
    }
    if col.data_type.trim().is_empty() {
        return Err(ApiError::new(
            ErrorCode::MigrationInvalid,
            format!("column '{}' missing data_type", col.name),
        ));
    }
    if col.is_primary_key && col.nullable {
        return Err(ApiError::new(
            ErrorCode::MigrationInvalid,
            format!("primary key column '{}' cannot be nullable", col.name),
        ));
    }
    if let Some(ref def) = col.default_expr {
        if contains_forbidden_sql_control(def) {
            return Err(ApiError::new(
                ErrorCode::MigrationInvalid,
                format!(
                    "column '{}' default expression contains forbidden SQL control tokens",
                    col.name
                ),
            ));
        }
    }
    // SQLite AUTOINCREMENT is ONLY valid on exact `INTEGER` primary key (never `BIGINT AUTOINCREMENT`)
    if engine == EngineKind::Sqlite
        && col.auto_increment
        && (!col.is_primary_key || !col.data_type.trim().eq_ignore_ascii_case("INTEGER"))
    {
        return Err(ApiError::new(
            ErrorCode::MigrationInvalid,
            format!(
                "SQLite AUTOINCREMENT on column '{}' requires exact 'INTEGER' PRIMARY KEY (got '{}')",
                col.name, col.data_type
            ),
        ));
    }
    Ok(())
}

fn validate_index_draft(idx: &IndexDraft, desired_cols: &HashSet<String>) -> Result<(), ApiError> {
    if idx.name.trim().is_empty() || idx.name.contains('\0') {
        return Err(ApiError::new(
            ErrorCode::MigrationInvalid,
            "index name must not be empty or contain NUL bytes",
        ));
    }
    if idx.columns.is_empty() {
        return Err(ApiError::new(
            ErrorCode::MigrationInvalid,
            format!("index '{}' must specify at least one column", idx.name),
        ));
    }
    for col in &idx.columns {
        if !desired_cols.contains(&col.to_ascii_lowercase()) {
            return Err(ApiError::new(
                ErrorCode::MigrationInvalid,
                format!("index '{}' references unknown column '{}'", idx.name, col),
            ));
        }
    }
    if let Some(ref method) = idx.method {
        if !method.trim().is_empty() && !is_safe_ascii_option(method.trim()) {
            return Err(ApiError::new(
                ErrorCode::MigrationInvalid,
                format!("index '{}' has invalid method '{}'", idx.name, method),
            ));
        }
    }
    if let Some(ref wh) = idx.where_clause {
        if contains_forbidden_sql_control(wh) {
            return Err(ApiError::new(
                ErrorCode::MigrationInvalid,
                format!(
                    "index '{}' WHERE clause contains forbidden SQL control tokens",
                    idx.name
                ),
            ));
        }
    }
    Ok(())
}

fn validate_check_draft(chk: &CheckConstraintDraft) -> Result<(), ApiError> {
    if chk.name.trim().is_empty() || chk.name.contains('\0') {
        return Err(ApiError::new(
            ErrorCode::MigrationInvalid,
            "CHECK constraint name must not be empty or contain NUL bytes",
        ));
    }
    if chk.expression.trim().is_empty() || contains_forbidden_sql_control(&chk.expression) {
        return Err(ApiError::new(
            ErrorCode::MigrationInvalid,
            format!(
                "CHECK constraint '{}' expression is empty or contains forbidden SQL control tokens",
                chk.name
            ),
        ));
    }
    Ok(())
}

/// Builds human-readable before/after object-level summary lines for Schema Designer preview.
pub fn build_draft_diff_summary(draft: &SchemaDraft) -> Vec<String> {
    let mut lines = Vec::new();
    let is_create = draft.existing_columns.is_empty();
    if is_create {
        let pks: Vec<&str> = draft
            .desired_columns
            .iter()
            .filter(|c| c.is_primary_key)
            .map(|c| c.name.as_str())
            .collect();
        lines.push(format!(
            "+ CREATE TABLE {} ({} 列{})",
            draft.table.name,
            draft.desired_columns.len(),
            if pks.is_empty() {
                String::new()
            } else {
                format!(", PK: ({})", pks.join(", "))
            }
        ));
        for idx in &draft.desired_indexes {
            lines.push(format!(
                "+ {} INDEX {} ({})",
                if idx.unique { "UNIQUE" } else { "REGULAR" },
                idx.name,
                idx.columns.join(", ")
            ));
        }
        for chk in &draft.desired_checks {
            lines.push(format!("+ CHECK {} ({})", chk.name, chk.expression.trim()));
        }
        for fk in group_foreign_keys(&draft.desired_foreign_keys) {
            lines.push(format!(
                "+ FOREIGN KEY ({}) -> {}({}) [ON DELETE {}, ON UPDATE {}]",
                fk.from_columns.join(", "),
                fk.to_table,
                fk.to_columns.join(", "),
                fk.on_delete,
                fk.on_update
            ));
        }
        return lines;
    }

    let ex_cols: HashMap<String, &ColumnDraft> = draft
        .existing_columns
        .iter()
        .map(|c| (c.name.to_ascii_lowercase(), c))
        .collect();
    let ds_cols: HashMap<String, &ColumnDraft> = draft
        .desired_columns
        .iter()
        .map(|c| (c.name.to_ascii_lowercase(), c))
        .collect();
    for c in &draft.desired_columns {
        match ex_cols.get(&c.name.to_ascii_lowercase()) {
            None => lines.push(format!("+ ADD COLUMN {} {}", c.name, c.data_type)),
            Some(prev) => {
                if !prev.data_type.eq_ignore_ascii_case(&c.data_type)
                    || prev.nullable != c.nullable
                    || prev.default_expr != c.default_expr
                    || prev.is_primary_key != c.is_primary_key
                    || prev.comment != c.comment
                {
                    lines.push(format!(
                        "~ MODIFY COLUMN {} ({} -> {})",
                        c.name, prev.data_type, c.data_type
                    ));
                }
            }
        }
    }
    for prev in &draft.existing_columns {
        if !ds_cols.contains_key(&prev.name.to_ascii_lowercase()) {
            lines.push(format!("- DROP COLUMN {}", prev.name));
        }
    }

    let ex_idx: HashMap<String, &IndexDraft> = draft
        .existing_indexes
        .iter()
        .map(|i| (i.name.to_ascii_lowercase(), i))
        .collect();
    let ds_idx: HashMap<String, &IndexDraft> = draft
        .desired_indexes
        .iter()
        .map(|i| (i.name.to_ascii_lowercase(), i))
        .collect();
    for idx in &draft.desired_indexes {
        match ex_idx.get(&idx.name.to_ascii_lowercase()) {
            None => lines.push(format!(
                "+ CREATE {}INDEX {} ({})",
                if idx.unique { "UNIQUE " } else { "" },
                idx.name,
                idx.columns.join(", ")
            )),
            Some(prev) if *prev != idx => lines.push(format!(
                "~ REBUILD {}INDEX {} ({})",
                if idx.unique { "UNIQUE " } else { "" },
                idx.name,
                idx.columns.join(", ")
            )),
            _ => {}
        }
    }
    for prev in &draft.existing_indexes {
        if !ds_idx.contains_key(&prev.name.to_ascii_lowercase()) {
            lines.push(format!("- DROP INDEX {}", prev.name));
        }
    }

    let ex_chk: HashMap<String, &CheckConstraintDraft> = draft
        .existing_checks
        .iter()
        .map(|c| (c.name.to_ascii_lowercase(), c))
        .collect();
    let ds_chk: HashMap<String, &CheckConstraintDraft> = draft
        .desired_checks
        .iter()
        .map(|c| (c.name.to_ascii_lowercase(), c))
        .collect();
    for chk in &draft.desired_checks {
        match ex_chk.get(&chk.name.to_ascii_lowercase()) {
            None => lines.push(format!(
                "+ ADD CHECK {} ({})",
                chk.name,
                chk.expression.trim()
            )),
            Some(prev) if *prev != chk => lines.push(format!(
                "~ MODIFY CHECK {} ({})",
                chk.name,
                chk.expression.trim()
            )),
            _ => {}
        }
    }
    for prev in &draft.existing_checks {
        if !ds_chk.contains_key(&prev.name.to_ascii_lowercase()) {
            lines.push(format!("- DROP CHECK {}", prev.name));
        }
    }

    let ex_fks: HashSet<String> = group_foreign_keys(&draft.existing_foreign_keys)
        .into_iter()
        .map(|f| f.canonical_key())
        .collect();
    let ds_fks: HashSet<String> = group_foreign_keys(&draft.desired_foreign_keys)
        .into_iter()
        .map(|f| f.canonical_key())
        .collect();
    for fk in group_foreign_keys(&draft.desired_foreign_keys) {
        if !ex_fks.contains(&fk.canonical_key()) {
            lines.push(format!(
                "+ ADD FK ({}) -> {}({})",
                fk.from_columns.join(", "),
                fk.to_table,
                fk.to_columns.join(", ")
            ));
        }
    }
    for fk in group_foreign_keys(&draft.existing_foreign_keys) {
        if !ds_fks.contains(&fk.canonical_key()) {
            lines.push(format!(
                "- DROP FK ({}) -> {}({})",
                fk.from_columns.join(", "),
                fk.to_table,
                fk.to_columns.join(", ")
            ));
        }
    }

    lines
}

pub fn make_drop_statement(
    raw_sql: String,
    allow_destructive_drop: bool,
    lock_impact: &str,
) -> PlannedStatement {
    if allow_destructive_drop {
        PlannedStatement {
            sql: raw_sql,
            destructive: true,
            requires_confirmation: true,
            commented_out: false,
            lock_impact: lock_impact.to_string(),
        }
    } else {
        PlannedStatement {
            sql: format!("-- [DESTRUCTIVE CONFIRMATION REQUIRED] {raw_sql}"),
            destructive: true,
            requires_confirmation: true,
            commented_out: true,
            lock_impact: lock_impact.to_string(),
        }
    }
}
