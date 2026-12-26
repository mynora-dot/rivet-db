use crate::api::protocol_v1::ApiError;
use crate::api::schema::{
    ColumnDraft, MigrationWarning, PlannedStatement, SchemaDraft, WarningSeverity,
};
use crate::drivers::{group_foreign_keys, GroupedForeignKey};
use crate::schema::planner::make_drop_statement;
use std::collections::{BTreeMap, HashMap};

fn q(ident: &str) -> String {
    format!("`{}`", ident.replace('`', "``"))
}

fn table_ref(draft: &SchemaDraft) -> String {
    match &draft.table.schema {
        Some(s) => format!("{}.{}", q(s), q(&draft.table.name)),
        None => q(&draft.table.name),
    }
}

fn format_mysql_column_def(col: &ColumnDraft) -> String {
    let mut parts = vec![q(&col.name), col.data_type.clone()];
    if !col.nullable {
        parts.push("NOT NULL".into());
    } else {
        parts.push("NULL".into());
    }
    if col.auto_increment {
        parts.push("AUTO_INCREMENT".into());
    }
    if let Some(ref def) = col.default_expr {
        parts.push(format!("DEFAULT {def}"));
    }
    if let Some(ref cmt) = col.comment {
        parts.push(format!("COMMENT '{}'", cmt.replace('\'', "''")));
    }
    parts.join(" ")
}

pub fn plan_mysql_ddl(
    draft: &SchemaDraft,
) -> Result<(Vec<PlannedStatement>, Vec<MigrationWarning>, bool), ApiError> {
    let tbl = table_ref(draft);
    let mut stmts = Vec::new();
    let mut warnings = Vec::new();
    let mut executable = true;

    if draft.existing_columns.is_empty() {
        let mut defs: Vec<String> = draft
            .desired_columns
            .iter()
            .map(format_mysql_column_def)
            .collect();
        let pks: Vec<String> = draft
            .desired_columns
            .iter()
            .filter(|c| c.is_primary_key)
            .map(|c| q(&c.name))
            .collect();
        if !pks.is_empty() {
            defs.push(format!("PRIMARY KEY ({})", pks.join(", ")));
        }
        for fk in group_foreign_keys(&draft.desired_foreign_keys) {
            match fk.format_actions_sql() {
                Ok(actions_sql) => {
                    let from_cols = fk
                        .from_columns
                        .iter()
                        .map(|c| q(c))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let to_cols = fk
                        .to_columns
                        .iter()
                        .map(|c| q(c))
                        .collect::<Vec<_>>()
                        .join(", ");
                    defs.push(format!(
                        "FOREIGN KEY ({from_cols}) REFERENCES {} ({to_cols}){actions_sql}",
                        q(&fk.to_table),
                    ));
                }
                Err(reason) => {
                    executable = false;
                    warnings.push(MigrationWarning {
                        severity: WarningSeverity::Warning,
                        code: "MYSQL_FK_ACTION_UNSUPPORTED".into(),
                        message: format!(
                            "Foreign key ({}) -> {}: {reason}",
                            fk.from_columns.join(", "),
                            fk.to_table
                        ),
                    });
                }
            }
        }
        stmts.push(PlannedStatement {
            sql: format!(
                "CREATE TABLE {tbl} (\n  {}\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;",
                defs.join(",\n  ")
            ),
            destructive: false,
            requires_confirmation: false,
            commented_out: false,
            lock_impact: "Creates new table (no existing table lock)".into(),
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
                stmts.push(PlannedStatement {
                    sql: format!(
                        "ALTER TABLE {tbl} ADD COLUMN {};",
                        format_mysql_column_def(col)
                    ),
                    destructive: false,
                    requires_confirmation: false,
                    commented_out: false,
                    lock_impact: "ALGORITHM=INSTANT or INPLACE depending on MySQL version".into(),
                });
            }
            Some(prev) => {
                if !prev.data_type.eq_ignore_ascii_case(&col.data_type)
                    || prev.nullable != col.nullable
                    || prev.default_expr != col.default_expr
                    || prev.comment != col.comment
                    || prev.auto_increment != col.auto_increment
                {
                    warnings.push(MigrationWarning {
                        severity: WarningSeverity::Warning,
                        code: "MYSQL_MODIFY_COLUMN_COPY".into(),
                        message: format!(
                            "MODIFY COLUMN '{}' may require table copy and metadata lock in MySQL",
                            col.name
                        ),
                    });
                    stmts.push(PlannedStatement {
                        sql: format!(
                            "ALTER TABLE {tbl} MODIFY COLUMN {};",
                            format_mysql_column_def(col)
                        ),
                        destructive: false,
                        requires_confirmation: true,
                        commented_out: false,
                        lock_impact: "INPLACE or COPY depending on type change".into(),
                    });
                }
                if prev.is_primary_key != col.is_primary_key {
                    executable = false;
                    warnings.push(MigrationWarning {
                        severity: WarningSeverity::Warning,
                        code: "MYSQL_PK_CHANGE_REQUIRES_MANUAL_PLAN".into(),
                        message: format!(
                            "Primary key change on column '{}' requires an explicit DROP/ADD PRIMARY KEY plan",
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
                message: format!("Dropping column '{}' permanently removes data", prev.name),
            });
            stmts.push(make_drop_statement(
                format!("ALTER TABLE {tbl} DROP COLUMN {};", q(&prev.name)),
                draft.allow_destructive_drop,
                "Metadata lock + potential table rebuild",
            ));
        }
    }

    let existing_fks: BTreeMap<String, GroupedForeignKey> =
        group_foreign_keys(&draft.existing_foreign_keys)
            .into_iter()
            .map(|f| (f.canonical_key(), f))
            .collect();
    let desired_fks: BTreeMap<String, GroupedForeignKey> =
        group_foreign_keys(&draft.desired_foreign_keys)
            .into_iter()
            .map(|f| (f.canonical_key(), f))
            .collect();
    for (k, fk) in &desired_fks {
        if !existing_fks.contains_key(k) {
            match fk.format_actions_sql() {
                Ok(actions_sql) => {
                    let from_cols = fk
                        .from_columns
                        .iter()
                        .map(|c| q(c))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let to_cols = fk
                        .to_columns
                        .iter()
                        .map(|c| q(c))
                        .collect::<Vec<_>>()
                        .join(", ");
                    stmts.push(PlannedStatement {
                        sql: format!(
                            "ALTER TABLE {tbl} ADD FOREIGN KEY ({from_cols}) REFERENCES {} ({to_cols}){actions_sql};",
                            q(&fk.to_table),
                        ),
                        destructive: false,
                        requires_confirmation: false,
                        commented_out: false,
                        lock_impact: "Metadata lock on child & referenced table".into(),
                    });
                }
                Err(reason) => {
                    executable = false;
                    warnings.push(MigrationWarning {
                        severity: WarningSeverity::Warning,
                        code: "MYSQL_FK_ACTION_UNSUPPORTED".into(),
                        message: format!(
                            "Foreign key ({}) -> {}: {reason}",
                            fk.from_columns.join(", "),
                            fk.to_table
                        ),
                    });
                }
            }
        }
    }
    for (k, fk) in &existing_fks {
        if !desired_fks.contains_key(k) {
            executable = false;
            warnings.push(MigrationWarning {
                severity: WarningSeverity::Warning,
                code: "MYSQL_FK_DROP_REQUIRES_CONSTRAINT_NAME".into(),
                message: format!(
                    "Dropping/modifying foreign key (({}) -> {}({})) requires explicit constraint name",
                    fk.from_columns.join(", "),
                    fk.to_table,
                    fk.to_columns.join(", ")
                ),
            });
        }
    }

    Ok((stmts, warnings, executable))
}
