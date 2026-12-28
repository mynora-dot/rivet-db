use crate::api::protocol_v1::ApiError;
use crate::api::schema::{
    ColumnDraft, MigrationPlanRequest, MigrationWarning, PlannedStatement, SchemaDraft,
    WarningSeverity,
};
use crate::commands::mutation::quote_ident_for_engine;
use crate::drivers::{
    group_foreign_keys, ColumnMeta, EngineKind, GroupedForeignKey, RoutineKind, SchemaObjectKind,
    SchemaSnapshot, TableMeta,
};
use crate::schema::planner::plan_ddl_migration;
use crate::security::sql_guard::QualifiedName;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SchemaDiffMode {
    ExecutableSameEngine,
    ReportOnlyCrossEngine,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TableDiffKind {
    Added,
    Removed,
    Modified,
    Unchanged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ColumnDiffKind {
    Added,
    Removed,
    TypeChanged,
    NullabilityChanged,
    PrimaryKeyChanged,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnDiffEntry {
    pub column_name: String,
    pub kind: ColumnDiffKind,
    pub source_detail: Option<String>,
    pub target_detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeyDiffEntry {
    pub kind: String,
    pub from_column: String,
    pub to_table: String,
    pub to_column: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_update: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_delete: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableDiffEntry {
    pub table_name: String,
    pub kind: TableDiffKind,
    pub column_diffs: Vec<ColumnDiffEntry>,
    pub fk_diffs: Vec<ForeignKeyDiffEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectDiffEntry {
    pub kind: SchemaObjectKind,
    pub schema: Option<String>,
    pub name: String,
    pub diff_kind: TableDiffKind,
    pub source_detail: Option<String>,
    pub target_detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaDiffSummary {
    pub added_tables: usize,
    pub removed_tables: usize,
    pub modified_tables: usize,
    pub unchanged_tables: usize,
    #[serde(default)]
    pub added_objects: usize,
    #[serde(default)]
    pub removed_objects: usize,
    #[serde(default)]
    pub modified_objects: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaDiffReport {
    pub source_engine: EngineKind,
    pub target_engine: EngineKind,
    pub source_schema_hash: String,
    pub target_schema_hash: String,
    pub mode: SchemaDiffMode,
    pub executable: bool,
    pub summary: SchemaDiffSummary,
    pub table_diffs: Vec<TableDiffEntry>,
    #[serde(default)]
    pub object_diffs: Vec<ObjectDiffEntry>,
    pub statements: Vec<PlannedStatement>,
    pub warnings: Vec<MigrationWarning>,
}

fn col_to_draft(c: &ColumnMeta) -> ColumnDraft {
    ColumnDraft {
        name: c.name.clone(),
        data_type: if c.data_type.trim().is_empty() {
            "TEXT".to_string()
        } else {
            c.data_type.clone()
        },
        nullable: c.nullable && !c.is_primary_key,
        is_primary_key: c.is_primary_key,
        auto_increment: false,
        default_expr: None,
        comment: None,
    }
}

fn grouped_fk_to_diff(kind: &str, fk: &GroupedForeignKey) -> ForeignKeyDiffEntry {
    ForeignKeyDiffEntry {
        kind: kind.to_string(),
        from_column: fk.from_columns.join(", "),
        to_table: fk.to_table.clone(),
        to_column: fk.to_columns.join(", "),
        on_update: if fk.on_update == "NO ACTION" {
            None
        } else {
            Some(fk.on_update.clone())
        },
        on_delete: if fk.on_delete == "NO ACTION" {
            None
        } else {
            Some(fk.on_delete.clone())
        },
    }
}

/// Computes a structured Schema Diff comparing `source` (desired) against `target` (existing).
/// - Same-engine (`source_engine == target_engine`): delegates to dialect-specific `plan_ddl_migration`
///   to produce safe SQL statements (destructive DROPs commented out by default).
/// - Cross-engine (`source_engine != target_engine`): strictly returns `ReportOnlyCrossEngine` with
///   `executable = false` and ZERO SQL statements (`statements.is_empty()`).
pub fn diff_schema_snapshots(
    source_engine: EngineKind,
    target_engine: EngineKind,
    source: &SchemaSnapshot,
    target: &SchemaSnapshot,
) -> Result<SchemaDiffReport, ApiError> {
    let same_engine = source_engine == target_engine;
    let source_map: BTreeMap<String, &TableMeta> = source
        .tables
        .iter()
        .map(|t| (t.name.to_ascii_lowercase(), t))
        .collect();
    let target_map: BTreeMap<String, &TableMeta> = target
        .tables
        .iter()
        .map(|t| (t.name.to_ascii_lowercase(), t))
        .collect();

    let all_table_keys: BTreeSet<String> = source_map
        .keys()
        .chain(target_map.keys())
        .cloned()
        .collect();

    // Order newly added tables topologically so referenced parent tables are created before
    // child tables carrying FOREIGN KEY constraints, followed by modified/removed/unchanged tables.
    let added_keys: BTreeSet<String> = all_table_keys
        .iter()
        .filter(|k| source_map.contains_key(*k) && !target_map.contains_key(*k))
        .cloned()
        .collect();
    let mut ordered_keys: Vec<String> = Vec::with_capacity(all_table_keys.len());
    let mut pending_added: BTreeSet<String> = added_keys.clone();
    while !pending_added.is_empty() {
        let ready: Vec<String> = pending_added
            .iter()
            .filter(|k| {
                let tbl = source_map[*k];
                tbl.foreign_keys.iter().all(|fk| {
                    let dep = fk.to_table.to_ascii_lowercase();
                    dep == **k || !pending_added.contains(&dep)
                })
            })
            .cloned()
            .collect();
        if ready.is_empty() {
            // Break cycles deterministically in alphabetical order
            if let Some(first) = pending_added.iter().next().cloned() {
                pending_added.remove(&first);
                ordered_keys.push(first);
            }
        } else {
            for k in ready {
                pending_added.remove(&k);
                ordered_keys.push(k);
            }
        }
    }
    for k in all_table_keys {
        if !added_keys.contains(&k) {
            ordered_keys.push(k);
        }
    }

    let mut table_diffs = Vec::new();
    let mut statements = Vec::new();
    let mut warnings = Vec::new();
    let mut added_tables = 0usize;
    let mut removed_tables = 0usize;
    let mut modified_tables = 0usize;
    let mut unchanged_tables = 0usize;
    let mut all_plans_executable = same_engine;

    if !same_engine {
        warnings.push(MigrationWarning {
            severity: WarningSeverity::Warning,
            code: "CROSS_ENGINE_REPORT_ONLY".into(),
            message: format!(
                "Cross-engine diff ({source_engine:?} -> {target_engine:?}) is strictly report-only; executable DDL generation is disabled"
            ),
        });
    }

    for key in ordered_keys {
        match (source_map.get(&key), target_map.get(&key)) {
            (Some(src_tbl), None) => {
                added_tables += 1;
                let column_diffs = src_tbl
                    .columns
                    .iter()
                    .map(|c| ColumnDiffEntry {
                        column_name: c.name.clone(),
                        kind: ColumnDiffKind::Added,
                        source_detail: Some(c.data_type.clone()),
                        target_detail: None,
                    })
                    .collect();
                let fk_diffs = group_foreign_keys(&src_tbl.foreign_keys)
                    .iter()
                    .map(|fk| grouped_fk_to_diff("added", fk))
                    .collect();
                table_diffs.push(TableDiffEntry {
                    table_name: src_tbl.name.clone(),
                    kind: TableDiffKind::Added,
                    column_diffs,
                    fk_diffs,
                });

                if same_engine && !src_tbl.columns.is_empty() {
                    let plan = plan_ddl_migration(&MigrationPlanRequest {
                        conn_id: target.conn_id.clone(),
                        generation: target.generation,
                        dry_run: true,
                        draft: SchemaDraft {
                            source_engine,
                            target_engine,
                            table: QualifiedName {
                                schema: src_tbl.schema.clone(),
                                name: src_tbl.name.clone(),
                            },
                            existing_columns: vec![],
                            desired_columns: src_tbl.columns.iter().map(col_to_draft).collect(),
                            existing_foreign_keys: vec![],
                            desired_foreign_keys: src_tbl.foreign_keys.clone(),
                            existing_indexes: vec![],
                            desired_indexes: vec![],
                            existing_checks: vec![],
                            desired_checks: vec![],
                            table_options: Default::default(),
                            allow_destructive_drop: false,
                        },
                    })?;
                    if !plan.executable {
                        all_plans_executable = false;
                    }
                    statements.extend(plan.statements);
                    warnings.extend(plan.warnings);
                }
            }
            (None, Some(tgt_tbl)) => {
                removed_tables += 1;
                let column_diffs = tgt_tbl
                    .columns
                    .iter()
                    .map(|c| ColumnDiffEntry {
                        column_name: c.name.clone(),
                        kind: ColumnDiffKind::Removed,
                        source_detail: None,
                        target_detail: Some(c.data_type.clone()),
                    })
                    .collect();
                table_diffs.push(TableDiffEntry {
                    table_name: tgt_tbl.name.clone(),
                    kind: TableDiffKind::Removed,
                    column_diffs,
                    fk_diffs: vec![],
                });

                if same_engine {
                    let quoted_tbl = quote_ident_for_engine(target_engine, &tgt_tbl.name)?;
                    statements.push(PlannedStatement {
                        sql: format!(
                            "-- [DESTRUCTIVE COMMENTED OUT BY DEFAULT] DROP TABLE {quoted_tbl};"
                        ),
                        destructive: true,
                        requires_confirmation: true,
                        commented_out: true,
                        lock_impact: "EXCLUSIVE TABLE DROP".into(),
                    });
                    warnings.push(MigrationWarning {
                        severity: WarningSeverity::Danger,
                        code: "DIFF_TABLE_DROP_COMMENTED".into(),
                        message: format!(
                            "Table '{}' exists only in target; DROP TABLE is commented out by default and requires explicit confirmation",
                            tgt_tbl.name
                        ),
                    });
                }
            }
            (Some(src_tbl), Some(tgt_tbl)) => {
                let src_cols: BTreeMap<String, &ColumnMeta> = src_tbl
                    .columns
                    .iter()
                    .map(|c| (c.name.to_ascii_lowercase(), c))
                    .collect();
                let tgt_cols: BTreeMap<String, &ColumnMeta> = tgt_tbl
                    .columns
                    .iter()
                    .map(|c| (c.name.to_ascii_lowercase(), c))
                    .collect();

                let mut col_diffs = Vec::new();
                for (ckey, sc) in &src_cols {
                    match tgt_cols.get(ckey) {
                        None => col_diffs.push(ColumnDiffEntry {
                            column_name: sc.name.clone(),
                            kind: ColumnDiffKind::Added,
                            source_detail: Some(sc.data_type.clone()),
                            target_detail: None,
                        }),
                        Some(tc) => {
                            if !sc.data_type.eq_ignore_ascii_case(&tc.data_type) {
                                col_diffs.push(ColumnDiffEntry {
                                    column_name: sc.name.clone(),
                                    kind: ColumnDiffKind::TypeChanged,
                                    source_detail: Some(sc.data_type.clone()),
                                    target_detail: Some(tc.data_type.clone()),
                                });
                            }
                            if sc.nullable != tc.nullable {
                                col_diffs.push(ColumnDiffEntry {
                                    column_name: sc.name.clone(),
                                    kind: ColumnDiffKind::NullabilityChanged,
                                    source_detail: Some(
                                        if sc.nullable { "NULL" } else { "NOT NULL" }.into(),
                                    ),
                                    target_detail: Some(
                                        if tc.nullable { "NULL" } else { "NOT NULL" }.into(),
                                    ),
                                });
                            }
                            if sc.is_primary_key != tc.is_primary_key {
                                col_diffs.push(ColumnDiffEntry {
                                    column_name: sc.name.clone(),
                                    kind: ColumnDiffKind::PrimaryKeyChanged,
                                    source_detail: Some(
                                        if sc.is_primary_key { "PK" } else { "NON-PK" }.into(),
                                    ),
                                    target_detail: Some(
                                        if tc.is_primary_key { "PK" } else { "NON-PK" }.into(),
                                    ),
                                });
                            }
                        }
                    }
                }
                for (ckey, tc) in &tgt_cols {
                    if !src_cols.contains_key(ckey) {
                        col_diffs.push(ColumnDiffEntry {
                            column_name: tc.name.clone(),
                            kind: ColumnDiffKind::Removed,
                            source_detail: None,
                            target_detail: Some(tc.data_type.clone()),
                        });
                    }
                }

                let src_fks: BTreeMap<String, GroupedForeignKey> =
                    group_foreign_keys(&src_tbl.foreign_keys)
                        .into_iter()
                        .map(|f| (f.canonical_key(), f))
                        .collect();
                let tgt_fks: BTreeMap<String, GroupedForeignKey> =
                    group_foreign_keys(&tgt_tbl.foreign_keys)
                        .into_iter()
                        .map(|f| (f.canonical_key(), f))
                        .collect();
                let mut fk_diffs = Vec::new();
                for (fkey, sfk) in &src_fks {
                    if !tgt_fks.contains_key(fkey) {
                        fk_diffs.push(grouped_fk_to_diff("added", sfk));
                    }
                }
                for (fkey, tfk) in &tgt_fks {
                    if !src_fks.contains_key(fkey) {
                        fk_diffs.push(grouped_fk_to_diff("removed", tfk));
                    }
                }

                if col_diffs.is_empty() && fk_diffs.is_empty() {
                    unchanged_tables += 1;
                    table_diffs.push(TableDiffEntry {
                        table_name: src_tbl.name.clone(),
                        kind: TableDiffKind::Unchanged,
                        column_diffs: vec![],
                        fk_diffs: vec![],
                    });
                } else {
                    modified_tables += 1;
                    table_diffs.push(TableDiffEntry {
                        table_name: src_tbl.name.clone(),
                        kind: TableDiffKind::Modified,
                        column_diffs: col_diffs,
                        fk_diffs,
                    });

                    if same_engine && !src_tbl.columns.is_empty() {
                        let plan = plan_ddl_migration(&MigrationPlanRequest {
                            conn_id: target.conn_id.clone(),
                            generation: target.generation,
                            dry_run: true,
                            draft: SchemaDraft {
                                source_engine,
                                target_engine,
                                table: QualifiedName {
                                    schema: tgt_tbl.schema.clone(),
                                    name: tgt_tbl.name.clone(),
                                },
                                existing_columns: tgt_tbl
                                    .columns
                                    .iter()
                                    .map(col_to_draft)
                                    .collect(),
                                desired_columns: src_tbl.columns.iter().map(col_to_draft).collect(),
                                existing_foreign_keys: tgt_tbl.foreign_keys.clone(),
                                desired_foreign_keys: src_tbl.foreign_keys.clone(),
                                existing_indexes: vec![],
                                desired_indexes: vec![],
                                existing_checks: vec![],
                                desired_checks: vec![],
                                table_options: Default::default(),
                                allow_destructive_drop: false,
                            },
                        })?;
                        if !plan.executable {
                            all_plans_executable = false;
                        }
                        statements.extend(plan.statements);
                        warnings.extend(plan.warnings);
                    }
                }
            }
            (None, None) => {}
        }
    }

    let mut object_diffs: Vec<ObjectDiffEntry> = Vec::new();
    let mut added_objects = 0usize;
    let mut removed_objects = 0usize;
    let mut modified_objects = 0usize;

    let mut compare_named_objects =
        |kind: SchemaObjectKind,
         src_items: BTreeMap<String, (Option<String>, String, String)>,
         tgt_items: BTreeMap<String, (Option<String>, String, String)>| {
            let all_keys: BTreeSet<String> =
                src_items.keys().chain(tgt_items.keys()).cloned().collect();
            for k in all_keys {
                match (src_items.get(&k), tgt_items.get(&k)) {
                    (Some((sc, name, def)), None) => {
                        added_objects += 1;
                        object_diffs.push(ObjectDiffEntry {
                            kind,
                            schema: sc.clone(),
                            name: name.clone(),
                            diff_kind: TableDiffKind::Added,
                            source_detail: Some(def.clone()),
                            target_detail: None,
                        });
                    }
                    (None, Some((sc, name, def))) => {
                        removed_objects += 1;
                        object_diffs.push(ObjectDiffEntry {
                            kind,
                            schema: sc.clone(),
                            name: name.clone(),
                            diff_kind: TableDiffKind::Removed,
                            source_detail: None,
                            target_detail: Some(def.clone()),
                        });
                    }
                    (Some((sc, name, sdef)), Some((_, _, tdef))) if sdef.trim() != tdef.trim() => {
                        modified_objects += 1;
                        object_diffs.push(ObjectDiffEntry {
                            kind,
                            schema: sc.clone(),
                            name: name.clone(),
                            diff_kind: TableDiffKind::Modified,
                            source_detail: Some(sdef.clone()),
                            target_detail: Some(tdef.clone()),
                        });
                    }
                    _ => {}
                }
            }
        };

    compare_named_objects(
        SchemaObjectKind::View,
        source
            .views
            .iter()
            .map(|v| {
                (
                    v.name.to_ascii_lowercase(),
                    (
                        v.schema.clone(),
                        v.name.clone(),
                        v.definition_sql.clone().unwrap_or_default(),
                    ),
                )
            })
            .collect(),
        target
            .views
            .iter()
            .map(|v| {
                (
                    v.name.to_ascii_lowercase(),
                    (
                        v.schema.clone(),
                        v.name.clone(),
                        v.definition_sql.clone().unwrap_or_default(),
                    ),
                )
            })
            .collect(),
    );
    compare_named_objects(
        SchemaObjectKind::Index,
        source
            .indexes
            .iter()
            .filter(|i| !i.is_primary)
            .map(|i| {
                (
                    format!(
                        "{}.{}",
                        i.table_name.to_ascii_lowercase(),
                        i.name.to_ascii_lowercase()
                    ),
                    (
                        i.schema.clone(),
                        i.name.clone(),
                        format!(
                            "{}ON {} ({})",
                            if i.unique { "UNIQUE " } else { "" },
                            i.table_name,
                            i.columns.join(", ")
                        ),
                    ),
                )
            })
            .collect(),
        target
            .indexes
            .iter()
            .filter(|i| !i.is_primary)
            .map(|i| {
                (
                    format!(
                        "{}.{}",
                        i.table_name.to_ascii_lowercase(),
                        i.name.to_ascii_lowercase()
                    ),
                    (
                        i.schema.clone(),
                        i.name.clone(),
                        format!(
                            "{}ON {} ({})",
                            if i.unique { "UNIQUE " } else { "" },
                            i.table_name,
                            i.columns.join(", ")
                        ),
                    ),
                )
            })
            .collect(),
    );
    compare_named_objects(
        SchemaObjectKind::Trigger,
        source
            .triggers
            .iter()
            .map(|t| {
                (
                    format!(
                        "{}.{}",
                        t.table_name.to_ascii_lowercase(),
                        t.name.to_ascii_lowercase()
                    ),
                    (
                        t.schema.clone(),
                        t.name.clone(),
                        t.definition_sql.clone().unwrap_or_default(),
                    ),
                )
            })
            .collect(),
        target
            .triggers
            .iter()
            .map(|t| {
                (
                    format!(
                        "{}.{}",
                        t.table_name.to_ascii_lowercase(),
                        t.name.to_ascii_lowercase()
                    ),
                    (
                        t.schema.clone(),
                        t.name.clone(),
                        t.definition_sql.clone().unwrap_or_default(),
                    ),
                )
            })
            .collect(),
    );
    compare_named_objects(
        SchemaObjectKind::Function,
        source
            .routines
            .iter()
            .filter(|r| r.kind == RoutineKind::Function)
            .map(|r| {
                (
                    format!(
                        "{}({})",
                        r.name.to_ascii_lowercase(),
                        r.arguments.as_deref().unwrap_or("")
                    ),
                    (
                        r.schema.clone(),
                        r.name.clone(),
                        r.definition_sql.clone().unwrap_or_default(),
                    ),
                )
            })
            .collect(),
        target
            .routines
            .iter()
            .filter(|r| r.kind == RoutineKind::Function)
            .map(|r| {
                (
                    format!(
                        "{}({})",
                        r.name.to_ascii_lowercase(),
                        r.arguments.as_deref().unwrap_or("")
                    ),
                    (
                        r.schema.clone(),
                        r.name.clone(),
                        r.definition_sql.clone().unwrap_or_default(),
                    ),
                )
            })
            .collect(),
    );
    compare_named_objects(
        SchemaObjectKind::Procedure,
        source
            .routines
            .iter()
            .filter(|r| r.kind == RoutineKind::Procedure)
            .map(|r| {
                (
                    format!(
                        "{}({})",
                        r.name.to_ascii_lowercase(),
                        r.arguments.as_deref().unwrap_or("")
                    ),
                    (
                        r.schema.clone(),
                        r.name.clone(),
                        r.definition_sql.clone().unwrap_or_default(),
                    ),
                )
            })
            .collect(),
        target
            .routines
            .iter()
            .filter(|r| r.kind == RoutineKind::Procedure)
            .map(|r| {
                (
                    format!(
                        "{}({})",
                        r.name.to_ascii_lowercase(),
                        r.arguments.as_deref().unwrap_or("")
                    ),
                    (
                        r.schema.clone(),
                        r.name.clone(),
                        r.definition_sql.clone().unwrap_or_default(),
                    ),
                )
            })
            .collect(),
    );

    let mode = if same_engine {
        SchemaDiffMode::ExecutableSameEngine
    } else {
        SchemaDiffMode::ReportOnlyCrossEngine
    };
    let executable = same_engine && all_plans_executable && !statements.is_empty();

    Ok(SchemaDiffReport {
        source_engine,
        target_engine,
        source_schema_hash: source.schema_hash.clone(),
        target_schema_hash: target.schema_hash.clone(),
        mode,
        executable,
        summary: SchemaDiffSummary {
            added_tables,
            removed_tables,
            modified_tables,
            unchanged_tables,
            added_objects,
            removed_objects,
            modified_objects,
        },
        table_diffs,
        object_diffs,
        statements,
        warnings,
    })
}
