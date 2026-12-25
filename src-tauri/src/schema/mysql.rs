use crate::api::protocol_v1::ApiError;
use crate::api::schema::{
    ColumnDraft, MigrationWarning, PlannedStatement, SchemaDraft, WarningSeverity,
};
use crate::drivers::ForeignKeyMeta;
use crate::schema::planner::make_drop_statement;
use std::collections::{BTreeMap, HashMap};

fn q(ident: &str) -> String {
    format!("`{}`", ident.replace('`', "``"))
}

fn fk_norm_key(fk: &ForeignKeyMeta) -> String {
    format!(
        "{}->{}({})",
        fk.from_column.to_ascii_lowercase(),
        fk.to_table.to_ascii_lowercase(),
        fk.to_column.to_ascii_lowercase()
    )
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
        for fk in &draft.desired_foreign_keys {
            defs.push(format!(
                "FOREIGN KEY ({}) REFERENCES {} ({})",
                q(&fk.from_column),
                q(&fk.to_table),
                q(&fk.to_column)
            ));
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
        return Ok((stmts, warnings, true));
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
            stmts.push(PlannedStatement {
                sql: format!(
                    "ALTER TABLE {tbl} ADD FOREIGN KEY ({}) REFERENCES {} ({});",
                    q(&fk.from_column),
                    q(&fk.to_table),
                    q(&fk.to_column)
                ),
                destructive: false,
                requires_confirmation: false,
                commented_out: false,
                lock_impact: "Metadata lock on child & referenced table".into(),
            });
        }
    }
    for (k, fk) in &existing_fks {
        if !desired_fks.contains_key(k) {
            executable = false;
            warnings.push(MigrationWarning {
                severity: WarningSeverity::Warning,
                code: "MYSQL_FK_DROP_REQUIRES_CONSTRAINT_NAME".into(),
                message: format!(
                    "Dropping foreign key ({} -> {}({})) requires explicit constraint name",
                    fk.from_column, fk.to_table, fk.to_column
                ),
            });
        }
    }

    Ok((stmts, warnings, executable))
}
