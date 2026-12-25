use crate::api::protocol_v1::ApiError;
use crate::api::schema::{
    ColumnDraft, MigrationWarning, PlannedStatement, SchemaDraft, WarningSeverity,
};
use crate::drivers::ForeignKeyMeta;
use crate::schema::planner::make_drop_statement;
use std::collections::{BTreeMap, HashMap};

fn q(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

fn fk_norm_key(fk: &ForeignKeyMeta) -> String {
    format!(
        "{}->{}({})",
        fk.from_column.to_ascii_lowercase(),
        fk.to_table.to_ascii_lowercase(),
        fk.to_column.to_ascii_lowercase()
    )
}

fn format_sqlite_column_def(col: &ColumnDraft, single_pk_autoinc: bool) -> String {
    let mut parts = vec![q(&col.name), col.data_type.clone()];
    if single_pk_autoinc && col.is_primary_key && col.auto_increment {
        // Exact valid SQLite syntax: `INTEGER PRIMARY KEY AUTOINCREMENT`
        parts.push("PRIMARY KEY AUTOINCREMENT".into());
    } else if !col.nullable {
        parts.push("NOT NULL".into());
    }
    if let Some(ref def) = col.default_expr {
        parts.push(format!("DEFAULT {def}"));
    }
    parts.join(" ")
}

pub fn plan_sqlite_ddl(
    draft: &SchemaDraft,
) -> Result<(Vec<PlannedStatement>, Vec<MigrationWarning>, bool), ApiError> {
    let tbl = q(&draft.table.name);
    let mut stmts = Vec::new();
    let mut warnings = Vec::new();
    let mut executable = true;

    if draft.existing_columns.is_empty() {
        let pks: Vec<&ColumnDraft> = draft
            .desired_columns
            .iter()
            .filter(|c| c.is_primary_key)
            .collect();
        let single_pk_autoinc = pks.len() == 1 && pks[0].auto_increment;

        let mut defs: Vec<String> = draft
            .desired_columns
            .iter()
            .map(|c| format_sqlite_column_def(c, single_pk_autoinc))
            .collect();

        if !pks.is_empty() && !single_pk_autoinc {
            let pk_list = pks
                .iter()
                .map(|c| q(&c.name))
                .collect::<Vec<_>>()
                .join(", ");
            defs.push(format!("PRIMARY KEY ({pk_list})"));
        }

        for fk in &draft.desired_foreign_keys {
            if fk.to_column == "(unknown)" {
                executable = false;
                warnings.push(MigrationWarning {
                    severity: WarningSeverity::Warning,
                    code: "SQLITE_FK_TARGET_UNKNOWN".into(),
                    message: format!(
                        "Foreign key on '{}' -> '{}' has unresolved target column and cannot be emitted automatically",
                        fk.from_column, fk.to_table
                    ),
                });
            } else {
                defs.push(format!(
                    "FOREIGN KEY ({}) REFERENCES {} ({})",
                    q(&fk.from_column),
                    q(&fk.to_table),
                    q(&fk.to_column)
                ));
            }
        }

        stmts.push(PlannedStatement {
            sql: format!("CREATE TABLE {tbl} (\n  {}\n);", defs.join(",\n  ")),
            destructive: false,
            requires_confirmation: false,
            commented_out: false,
            lock_impact: "SQLite exclusive write lock during schema update".into(),
        });
        return Ok((stmts, warnings, executable));
    }

    let existing_map: HashMap<String, &ColumnDraft> = draft
        .existing_columns
        .iter()
        .map(|c| (c.name.to_ascii_lowercase(), c))
        .collect();
    let desired_map: HashMap<String, &ColumnDraft> = draft
        .desired_columns
        .iter()
        .map(|c| (c.name.to_ascii_lowercase(), c))
        .collect();

    for col in &draft.desired_columns {
        let key = col.name.to_ascii_lowercase();
        match existing_map.get(&key) {
            None => {
                if !col.nullable && col.default_expr.is_none() {
                    warnings.push(MigrationWarning {
                        severity: WarningSeverity::Warning,
                        code: "SQLITE_NOT_NULL_REQUIRES_DEFAULT".into(),
                        message: format!(
                            "SQLite ADD COLUMN '{}' with NOT NULL requires a non-NULL DEFAULT",
                            col.name
                        ),
                    });
                }
                stmts.push(PlannedStatement {
                    sql: format!(
                        "ALTER TABLE {tbl} ADD COLUMN {};",
                        format_sqlite_column_def(col, false)
                    ),
                    destructive: false,
                    requires_confirmation: false,
                    commented_out: false,
                    lock_impact: "SQLite write lock (metadata-only ADD COLUMN)".into(),
                });
            }
            Some(prev) => {
                if !prev.data_type.eq_ignore_ascii_case(&col.data_type)
                    || prev.nullable != col.nullable
                    || prev.default_expr != col.default_expr
                    || prev.is_primary_key != col.is_primary_key
                    || prev.auto_increment != col.auto_increment
                {
                    // NEVER emit invalid MySQL `MODIFY COLUMN` on SQLite AND mark plan non-executable
                    // so callers never silently treat a 0-statement rebuild-required diff as applied!
                    executable = false;
                    warnings.push(MigrationWarning {
                        severity: WarningSeverity::Warning,
                        code: "SQLITE_TABLE_REBUILD_REQUIRED".into(),
                        message: format!(
                            "SQLite does not support ALTER/MODIFY COLUMN (type, nullability, default, or PK) on '{}'; explicit table rebuild migration is required",
                            col.name
                        ),
                    });
                }
            }
        }
    }

    for prev in &draft.existing_columns {
        if !desired_map.contains_key(&prev.name.to_ascii_lowercase()) {
            warnings.push(MigrationWarning {
                severity: WarningSeverity::Danger,
                code: "DESTRUCTIVE_DROP_COLUMN".into(),
                message: format!(
                    "Dropping column '{}' permanently removes data (SQLite >= 3.35 required)",
                    prev.name
                ),
            });
            stmts.push(make_drop_statement(
                format!("ALTER TABLE {tbl} DROP COLUMN {};", q(&prev.name)),
                draft.allow_destructive_drop,
                "SQLite exclusive write lock (destructive drop)",
            ));
        }
    }

    let existing_fks: BTreeMap<String, &ForeignKeyMeta> = draft
        .existing_foreign_keys
        .iter()
        .map(|f| (fk_norm_key(f), f))
        .collect();
    let desired_fks: BTreeMap<String, &ForeignKeyMeta> = draft
        .desired_foreign_keys
        .iter()
        .map(|f| (fk_norm_key(f), f))
        .collect();

    for (k, fk) in &desired_fks {
        if !existing_fks.contains_key(k) {
            executable = false;
            warnings.push(MigrationWarning {
                severity: WarningSeverity::Warning,
                code: "SQLITE_FK_REBUILD_REQUIRED".into(),
                message: format!(
                    "SQLite does not support adding foreign key ({} -> {}({})) via ALTER TABLE; explicit table rebuild migration is required",
                    fk.from_column, fk.to_table, fk.to_column
                ),
            });
        }
    }
    for (k, fk) in &existing_fks {
        if !desired_fks.contains_key(k) {
            executable = false;
            warnings.push(MigrationWarning {
                severity: WarningSeverity::Warning,
                code: "SQLITE_FK_REBUILD_REQUIRED".into(),
                message: format!(
                    "SQLite does not support dropping foreign key ({} -> {}({})) via ALTER TABLE; explicit table rebuild migration is required",
                    fk.from_column, fk.to_table, fk.to_column
                ),
            });
        }
    }

    Ok((stmts, warnings, executable))
}
