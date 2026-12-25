use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::api::schema::{
    ColumnDraft, MigrationPlan, MigrationPlanRequest, MigrationWarning, PlannedStatement,
    SchemaDraft, WarningSeverity,
};
use crate::drivers::EngineKind;
use crate::schema::{mysql, postgres, sqlite};
use std::collections::HashSet;
use uuid::Uuid;

/// Plans a dialect-specific, fail-closed DDL migration or cross-engine report-only diff.
/// - Validates table name, unique column names, non-nullable PKs, safe default expressions, and engine-specific constraints.
/// - Cross-engine drafts ALWAYS produce `executable = false` report-only plans with zero executable SQL.
/// - Destructive DROP statements are commented out by default and require explicit confirmation.
pub fn plan_ddl_migration(req: &MigrationPlanRequest) -> Result<MigrationPlan, ApiError> {
    let draft = &req.draft;
    validate_schema_draft(draft)?;

    let plan_id = Uuid::new_v4().to_string();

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
        statements,
        warnings,
    })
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

    let mut seen = HashSet::new();
    for col in &draft.desired_columns {
        validate_column_draft(draft.target_engine, col)?;
        let key = col.name.to_ascii_lowercase();
        if !seen.insert(key) {
            return Err(ApiError::new(
                ErrorCode::MigrationInvalid,
                format!("duplicate column name '{}'", col.name),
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
        if def.contains(';') || def.contains("--") || def.contains("/*") || def.contains('\0') {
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
