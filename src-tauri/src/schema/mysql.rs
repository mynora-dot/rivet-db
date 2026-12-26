use crate::api::protocol_v1::ApiError;
use crate::api::schema::{
    CheckConstraintDraft, ColumnDraft, IndexDraft, MigrationWarning, PlannedStatement, SchemaDraft,
    WarningSeverity,
};
use crate::drivers::{group_foreign_keys, GroupedForeignKey};
use crate::schema::planner::make_drop_statement;
use std::collections::{BTreeMap, HashMap};

fn q(ident: &str) -> String {
    format!("`{}`", ident.replace('`', "``"))
}

fn format_mysql_create_index(tbl: &str, idx: &IndexDraft) -> PlannedStatement {
    let unique = if idx.unique { "UNIQUE " } else { "" };
    let cols = idx
        .columns
        .iter()
        .map(|c| q(c))
        .collect::<Vec<_>>()
        .join(", ");
    PlannedStatement {
        sql: format!("CREATE {unique}INDEX {} ON {tbl} ({cols});", q(&idx.name)),
        destructive: false,
        requires_confirmation: false,
        commented_out: false,
        lock_impact: "INPLACE index creation (shared metadata lock)".into(),
    }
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
        for idx in &draft.desired_indexes {
            let cols = idx
                .columns
                .iter()
                .map(|c| q(c))
                .collect::<Vec<_>>()
                .join(", ");
            if idx.unique {
                defs.push(format!("UNIQUE KEY {} ({cols})", q(&idx.name)));
            } else {
                defs.push(format!("KEY {} ({cols})", q(&idx.name)));
            }
        }
        for chk in &draft.desired_checks {
            defs.push(format!(
                "CONSTRAINT {} CHECK ({})",
                q(&chk.name),
                chk.expression.trim()
            ));
        }
        let charset = draft
            .table_options
            .charset
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("utf8mb4");
        let collate_sql = draft
            .table_options
            .collation
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|c| format!(" COLLATE={c}"))
            .unwrap_or_default();
        let comment_sql = draft
            .table_options
            .comment
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|c| format!(" COMMENT='{}'", c.replace('\'', "''")))
            .unwrap_or_default();
        stmts.push(PlannedStatement {
            sql: format!(
                "CREATE TABLE {tbl} (\n  {}\n) ENGINE=InnoDB DEFAULT CHARSET={charset}{collate_sql}{comment_sql};",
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

    // Indexes / Unique Indexes on existing MySQL tables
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
    for prev in &draft.existing_indexes {
        let key = prev.name.to_ascii_lowercase();
        match ds_idx.get(&key) {
            None => {
                warnings.push(MigrationWarning {
                    severity: WarningSeverity::Danger,
                    code: "DESTRUCTIVE_DROP_INDEX".into(),
                    message: format!("Dropping index '{}' on MySQL table", prev.name),
                });
                stmts.push(make_drop_statement(
                    format!("DROP INDEX {} ON {tbl};", q(&prev.name)),
                    draft.allow_destructive_drop,
                    "Metadata lock (drop index)",
                ));
            }
            Some(next) if *next != prev => {
                stmts.push(make_drop_statement(
                    format!("DROP INDEX {} ON {tbl};", q(&prev.name)),
                    draft.allow_destructive_drop,
                    "Metadata lock (rebuild index drop)",
                ));
                stmts.push(format_mysql_create_index(&tbl, next));
            }
            _ => {}
        }
    }
    for idx in &draft.desired_indexes {
        if !ex_idx.contains_key(&idx.name.to_ascii_lowercase()) {
            stmts.push(format_mysql_create_index(&tbl, idx));
        }
    }

    // CHECK constraints on existing MySQL 8+ tables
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
    for prev in &draft.existing_checks {
        let key = prev.name.to_ascii_lowercase();
        if ds_chk.get(&key).copied() != Some(prev) {
            warnings.push(MigrationWarning {
                severity: WarningSeverity::Danger,
                code: "DESTRUCTIVE_DROP_CHECK".into(),
                message: format!("Dropping CHECK constraint '{}'", prev.name),
            });
            stmts.push(make_drop_statement(
                format!("ALTER TABLE {tbl} DROP CHECK {};", q(&prev.name)),
                draft.allow_destructive_drop,
                "Metadata lock (drop CHECK constraint)",
            ));
        }
    }
    for chk in &draft.desired_checks {
        if ex_chk.get(&chk.name.to_ascii_lowercase()).copied() != Some(chk) {
            stmts.push(PlannedStatement {
                sql: format!(
                    "ALTER TABLE {tbl} ADD CONSTRAINT {} CHECK ({});",
                    q(&chk.name),
                    chk.expression.trim()
                ),
                destructive: false,
                requires_confirmation: true,
                commented_out: false,
                lock_impact: "Metadata lock (validates existing rows against CHECK)".into(),
            });
        }
    }

    if let Some(ref tbl_cmt) = draft.table_options.comment {
        if !tbl_cmt.trim().is_empty() {
            stmts.push(PlannedStatement {
                sql: format!(
                    "ALTER TABLE {tbl} COMMENT = '{}';",
                    tbl_cmt.replace('\'', "''")
                ),
                destructive: false,
                requires_confirmation: false,
                commented_out: false,
                lock_impact: "Metadata-only table comment update".into(),
            });
        }
    }

    Ok((stmts, warnings, executable))
}
