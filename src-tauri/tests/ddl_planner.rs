use rivet_db_lib::api::protocol_v1::ErrorCode;
use rivet_db_lib::api::schema::{ColumnDraft, MigrationPlanRequest, SchemaDraft, WarningSeverity};
use rivet_db_lib::drivers::EngineKind;
use rivet_db_lib::schema::planner::plan_ddl_migration;
use rivet_db_lib::security::sql_guard::QualifiedName;

fn col(name: &str, data_type: &str, nullable: bool, pk: bool, auto_inc: bool) -> ColumnDraft {
    ColumnDraft {
        name: name.into(),
        data_type: data_type.into(),
        nullable,
        is_primary_key: pk,
        auto_increment: auto_inc,
        default_expr: None,
        comment: None,
    }
}

#[test]
fn ddl_planner_generates_valid_engine_specific_sql_and_comments_drop_by_default() {
    // 1. SQLite valid CREATE TABLE with exact INTEGER PRIMARY KEY AUTOINCREMENT
    let sqlite_create = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "sq-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Sqlite,
            target_engine: EngineKind::Sqlite,
            table: QualifiedName {
                schema: None,
                name: "orders".into(),
            },
            existing_columns: vec![],
            desired_columns: vec![
                col("id", "INTEGER", false, true, true),
                col("order_no", "TEXT", false, false, false),
            ],
            existing_foreign_keys: vec![],
            desired_foreign_keys: vec![],
            existing_indexes: vec![],
            desired_indexes: vec![],
            existing_checks: vec![],
            desired_checks: vec![],
            table_options: Default::default(),
            allow_destructive_drop: false,
        },
    })
    .expect("valid sqlite CREATE TABLE plan");
    assert!(sqlite_create.executable);
    assert!(sqlite_create.statements[0]
        .sql
        .contains("\"id\" INTEGER PRIMARY KEY AUTOINCREMENT"));

    // 2. PostgreSQL ALTER with ADD, TYPE change, and commented DROP by default
    let pg_alter = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "pg-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Postgres,
            target_engine: EngineKind::Postgres,
            table: QualifiedName {
                schema: Some("public".into()),
                name: "orders".into(),
            },
            existing_columns: vec![
                col("id", "BIGINT", false, true, false),
                col("status", "VARCHAR(16)", false, false, false),
                col("legacy_col", "TEXT", true, false, false),
            ],
            desired_columns: vec![
                col("id", "BIGINT", false, true, false),
                col("status", "TEXT", false, false, false),
                col("coupon_code", "TEXT", true, false, false),
            ],
            existing_foreign_keys: vec![],
            desired_foreign_keys: vec![],
            existing_indexes: vec![],
            desired_indexes: vec![],
            existing_checks: vec![],
            desired_checks: vec![],
            table_options: Default::default(),
            allow_destructive_drop: false,
        },
    })
    .expect("valid PG ALTER plan");
    assert!(pg_alter.executable);
    let drop_stmt = pg_alter
        .statements
        .iter()
        .find(|s| s.destructive)
        .expect("must contain DROP statement");
    assert!(drop_stmt.commented_out);
    assert!(drop_stmt.requires_confirmation);
    assert!(drop_stmt
        .sql
        .starts_with("-- [DESTRUCTIVE CONFIRMATION REQUIRED]"));
    assert!(pg_alter
        .statements
        .iter()
        .any(|s| s.sql.contains("ALTER COLUMN \"status\" TYPE TEXT")));

    // 3. MySQL uses backticks and MODIFY COLUMN (only for MySQL!)
    let my_alter = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "my-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Mysql,
            target_engine: EngineKind::Mysql,
            table: QualifiedName {
                schema: Some("shop".into()),
                name: "orders".into(),
            },
            existing_columns: vec![col("status", "VARCHAR(16)", false, false, false)],
            desired_columns: vec![col("status", "VARCHAR(64)", false, false, false)],
            existing_foreign_keys: vec![],
            desired_foreign_keys: vec![],
            existing_indexes: vec![],
            desired_indexes: vec![],
            existing_checks: vec![],
            desired_checks: vec![],
            table_options: Default::default(),
            allow_destructive_drop: false,
        },
    })
    .expect("valid MySQL ALTER plan");
    assert!(my_alter.executable);
    assert!(my_alter.statements[0]
        .sql
        .contains("ALTER TABLE `shop`.`orders` MODIFY COLUMN `status` VARCHAR(64) NOT NULL;"));
}

#[test]
fn ddl_planner_forbids_cross_engine_execution_sqlite_bigint_autoinc_and_invalid_drafts() {
    // 1. Cross-engine SQLite -> MySQL MUST return executable = false report-only
    let cross = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "diff-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Sqlite,
            target_engine: EngineKind::Mysql,
            table: QualifiedName {
                schema: None,
                name: "orders".into(),
            },
            existing_columns: vec![col("id", "INTEGER", false, true, false)],
            desired_columns: vec![
                col("id", "BIGINT", false, true, false),
                col("total", "DECIMAL(38,18)", false, false, false),
            ],
            existing_foreign_keys: vec![],
            desired_foreign_keys: vec![],
            existing_indexes: vec![],
            desired_indexes: vec![],
            existing_checks: vec![],
            desired_checks: vec![],
            table_options: Default::default(),
            allow_destructive_drop: false,
        },
    })
    .expect("cross-engine returns report-only plan");
    assert!(!cross.executable);
    assert!(cross.statements.is_empty());
    assert!(cross
        .warnings
        .iter()
        .any(|w| w.code == "CROSS_ENGINE_REPORT_ONLY"));

    // 2. SQLite BIGINT AUTOINCREMENT rejected fail-closed with MIGRATION_INVALID
    let bad_sqlite_ai = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "sq-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Sqlite,
            target_engine: EngineKind::Sqlite,
            table: QualifiedName {
                schema: None,
                name: "orders".into(),
            },
            existing_columns: vec![],
            desired_columns: vec![col("id", "BIGINT", false, true, true)],
            existing_foreign_keys: vec![],
            desired_foreign_keys: vec![],
            existing_indexes: vec![],
            desired_indexes: vec![],
            existing_checks: vec![],
            desired_checks: vec![],
            table_options: Default::default(),
            allow_destructive_drop: false,
        },
    })
    .unwrap_err();
    assert_eq!(bad_sqlite_ai.code, ErrorCode::MigrationInvalid);

    // 3. SQLite column type change warns table rebuild required and NEVER emits MODIFY COLUMN
    let sqlite_rebuild = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "sq-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Sqlite,
            target_engine: EngineKind::Sqlite,
            table: QualifiedName {
                schema: None,
                name: "orders".into(),
            },
            existing_columns: vec![col("amount", "TEXT", false, false, false)],
            desired_columns: vec![col("amount", "INTEGER", false, false, false)],
            existing_foreign_keys: vec![],
            desired_foreign_keys: vec![],
            existing_indexes: vec![],
            desired_indexes: vec![],
            existing_checks: vec![],
            desired_checks: vec![],
            table_options: Default::default(),
            allow_destructive_drop: false,
        },
    })
    .expect("sqlite alter produces rebuild warning");
    assert!(sqlite_rebuild
        .statements
        .iter()
        .all(|s| !s.sql.contains("MODIFY COLUMN")));
    assert!(sqlite_rebuild.warnings.iter().any(
        |w| w.code == "SQLITE_TABLE_REBUILD_REQUIRED" && w.severity == WarningSeverity::Warning
    ));

    // 4. Duplicate column name, nullable PK, and injected `;` in default expression fail-closed
    let dup_err = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "pg-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Postgres,
            target_engine: EngineKind::Postgres,
            table: QualifiedName {
                schema: None,
                name: "orders".into(),
            },
            existing_columns: vec![],
            desired_columns: vec![
                col("id", "BIGINT", false, true, false),
                col("ID", "TEXT", true, false, false),
            ],
            existing_foreign_keys: vec![],
            desired_foreign_keys: vec![],
            existing_indexes: vec![],
            desired_indexes: vec![],
            existing_checks: vec![],
            desired_checks: vec![],
            table_options: Default::default(),
            allow_destructive_drop: false,
        },
    })
    .unwrap_err();
    assert_eq!(dup_err.code, ErrorCode::MigrationInvalid);

    let nullable_pk = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "pg-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Postgres,
            target_engine: EngineKind::Postgres,
            table: QualifiedName {
                schema: None,
                name: "orders".into(),
            },
            existing_columns: vec![],
            desired_columns: vec![col("id", "BIGINT", true, true, false)],
            existing_foreign_keys: vec![],
            desired_foreign_keys: vec![],
            existing_indexes: vec![],
            desired_indexes: vec![],
            existing_checks: vec![],
            desired_checks: vec![],
            table_options: Default::default(),
            allow_destructive_drop: false,
        },
    })
    .unwrap_err();
    assert_eq!(nullable_pk.code, ErrorCode::MigrationInvalid);

    let mut bad_def = col("status", "TEXT", false, false, false);
    bad_def.default_expr = Some("'ok'; DROP TABLE orders; --".into());
    let def_err = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "pg-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Postgres,
            target_engine: EngineKind::Postgres,
            table: QualifiedName {
                schema: None,
                name: "orders".into(),
            },
            existing_columns: vec![],
            desired_columns: vec![bad_def],
            existing_foreign_keys: vec![],
            desired_foreign_keys: vec![],
            existing_indexes: vec![],
            desired_indexes: vec![],
            existing_checks: vec![],
            desired_checks: vec![],
            table_options: Default::default(),
            allow_destructive_drop: false,
        },
    })
    .unwrap_err();
    assert_eq!(def_err.code, ErrorCode::MigrationInvalid);
}

#[test]
fn ddl_planner_detects_default_changes_and_marks_sqlite_rebuild_non_executable() {
    // 1. PostgreSQL default expression change emits SET DEFAULT / DROP DEFAULT (never silently empty!)
    let mut pg_old = col("status", "TEXT", false, false, false);
    pg_old.default_expr = None;
    let mut pg_new = col("status", "TEXT", false, false, false);
    pg_new.default_expr = Some("'PENDING'".into());

    let pg_set_def = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "pg-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Postgres,
            target_engine: EngineKind::Postgres,
            table: QualifiedName {
                schema: Some("public".into()),
                name: "orders".into(),
            },
            existing_columns: vec![pg_old.clone()],
            desired_columns: vec![pg_new.clone()],
            existing_foreign_keys: vec![],
            desired_foreign_keys: vec![],
            existing_indexes: vec![],
            desired_indexes: vec![],
            existing_checks: vec![],
            desired_checks: vec![],
            table_options: Default::default(),
            allow_destructive_drop: false,
        },
    })
    .unwrap();
    assert!(pg_set_def.executable);
    assert!(pg_set_def.statements.iter().any(|s| s
        .sql
        .contains("ALTER COLUMN \"status\" SET DEFAULT 'PENDING';")));

    let pg_drop_def = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "pg-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Postgres,
            target_engine: EngineKind::Postgres,
            table: QualifiedName {
                schema: Some("public".into()),
                name: "orders".into(),
            },
            existing_columns: vec![pg_new],
            desired_columns: vec![pg_old],
            existing_foreign_keys: vec![],
            desired_foreign_keys: vec![],
            existing_indexes: vec![],
            desired_indexes: vec![],
            existing_checks: vec![],
            desired_checks: vec![],
            table_options: Default::default(),
            allow_destructive_drop: false,
        },
    })
    .unwrap();
    assert!(pg_drop_def.executable);
    assert!(pg_drop_def
        .statements
        .iter()
        .any(|s| s.sql.contains("ALTER COLUMN \"status\" DROP DEFAULT;")));

    // 2. SQLite default expression change MUST warn SQLITE_TABLE_REBUILD_REQUIRED and set executable = false
    let mut sq_old = col("status", "TEXT", false, false, false);
    sq_old.default_expr = Some("'A'".into());
    let mut sq_new = col("status", "TEXT", false, false, false);
    sq_new.default_expr = Some("'B'".into());

    let sq_plan = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "sq-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Sqlite,
            target_engine: EngineKind::Sqlite,
            table: QualifiedName {
                schema: None,
                name: "orders".into(),
            },
            existing_columns: vec![sq_old],
            desired_columns: vec![sq_new],
            existing_foreign_keys: vec![],
            desired_foreign_keys: vec![],
            existing_indexes: vec![],
            desired_indexes: vec![],
            existing_checks: vec![],
            desired_checks: vec![],
            table_options: Default::default(),
            allow_destructive_drop: false,
        },
    })
    .unwrap();
    assert!(
        !sq_plan.executable,
        "SQLite column default change requires table rebuild and MUST set executable=false"
    );
    assert!(sq_plan
        .warnings
        .iter()
        .any(|w| w.code == "SQLITE_TABLE_REBUILD_REQUIRED"));
}

#[test]
fn t4_02_schema_diff_same_engine_vs_cross_engine_report_only() {
    use rivet_db_lib::drivers::{ColumnMeta, ForeignKeyMeta, SchemaSnapshot, TableMeta};
    use rivet_db_lib::schema::diff::{diff_schema_snapshots, SchemaDiffMode, TableDiffKind};

    let source_snap = SchemaSnapshot {
        conn_id: "src-1".into(),
        generation: 1,
        schema_hash: "src-hash".into(),
        tables: vec![
            TableMeta {
                schema: None,
                name: "users".into(),
                columns: vec![
                    ColumnMeta {
                        name: "id".into(),
                        data_type: "INTEGER".into(),
                        nullable: false,
                        is_primary_key: true,
                    },
                    ColumnMeta {
                        name: "email".into(),
                        data_type: "TEXT".into(),
                        nullable: false,
                        is_primary_key: false,
                    },
                    ColumnMeta {
                        name: "tier".into(),
                        data_type: "TEXT".into(),
                        nullable: true,
                        is_primary_key: false,
                    },
                ],
                foreign_keys: vec![],
                row_count_estimate: None,
                data_length_bytes: None,
                engine: None,
                update_time: None,
                comment: None,
            },
            TableMeta {
                schema: None,
                name: "orders".into(),
                columns: vec![
                    ColumnMeta {
                        name: "id".into(),
                        data_type: "INTEGER".into(),
                        nullable: false,
                        is_primary_key: true,
                    },
                    ColumnMeta {
                        name: "user_id".into(),
                        data_type: "INTEGER".into(),
                        nullable: false,
                        is_primary_key: false,
                    },
                ],
                foreign_keys: vec![ForeignKeyMeta {
                    from_column: "user_id".into(),
                    to_table: "users".into(),
                    to_column: "id".into(),
                    constraint_id: Some(0),
                    seq: 0,
                    on_update: None,
                    on_delete: None,
                }],
                row_count_estimate: None,
                data_length_bytes: None,
                engine: None,
                update_time: None,
                comment: None,
            },
        ],
        schemas: vec!["main".into()],
        views: vec![],
        indexes: vec![],
        triggers: vec![],
        routines: vec![],
    };

    let target_snap = SchemaSnapshot {
        conn_id: "tgt-1".into(),
        generation: 1,
        schema_hash: "tgt-hash".into(),
        tables: vec![
            TableMeta {
                schema: None,
                name: "users".into(),
                columns: vec![
                    ColumnMeta {
                        name: "id".into(),
                        data_type: "INTEGER".into(),
                        nullable: false,
                        is_primary_key: true,
                    },
                    ColumnMeta {
                        name: "email".into(),
                        data_type: "TEXT".into(),
                        nullable: false,
                        is_primary_key: false,
                    },
                ],
                foreign_keys: vec![],
                row_count_estimate: None,
                data_length_bytes: None,
                engine: None,
                update_time: None,
                comment: None,
            },
            TableMeta {
                schema: None,
                name: "legacy_logs".into(),
                columns: vec![ColumnMeta {
                    name: "id".into(),
                    data_type: "INTEGER".into(),
                    nullable: false,
                    is_primary_key: true,
                }],
                foreign_keys: vec![],
                row_count_estimate: None,
                data_length_bytes: None,
                engine: None,
                update_time: None,
                comment: None,
            },
        ],
        schemas: vec!["main".into()],
        views: vec![],
        indexes: vec![],
        triggers: vec![],
        routines: vec![],
    };

    // 1. Same-engine SQLite -> SQLite produces executable CREATE + ALTER + commented DROP TABLE
    let same = diff_schema_snapshots(
        EngineKind::Sqlite,
        EngineKind::Sqlite,
        &source_snap,
        &target_snap,
    )
    .expect("same-engine schema diff should succeed");
    assert_eq!(same.mode, SchemaDiffMode::ExecutableSameEngine);
    assert!(same.executable);
    assert_eq!(same.summary.added_tables, 1); // orders
    assert_eq!(same.summary.modified_tables, 1); // users (+tier)
    assert_eq!(same.summary.removed_tables, 1); // legacy_logs
    assert!(same
        .statements
        .iter()
        .any(|s| s.sql.contains("CREATE TABLE") && s.sql.contains("orders")));
    assert!(same.statements.iter().any(|s| s.sql.contains("ALTER TABLE")
        && s.sql.contains("ADD COLUMN")
        && s.sql.contains("tier")));
    let drop_stmt = same
        .statements
        .iter()
        .find(|s| s.sql.contains("DROP TABLE") && s.sql.contains("legacy_logs"))
        .expect("removed table generates commented DROP TABLE");
    assert!(drop_stmt.destructive && drop_stmt.commented_out && drop_stmt.requires_confirmation);

    // 2. Cross-engine SQLite -> Postgres strictly returns ReportOnlyCrossEngine with ZERO SQL statements!
    let cross = diff_schema_snapshots(
        EngineKind::Sqlite,
        EngineKind::Postgres,
        &source_snap,
        &target_snap,
    )
    .expect("cross-engine diff returns structured report");
    assert_eq!(cross.mode, SchemaDiffMode::ReportOnlyCrossEngine);
    assert!(!cross.executable);
    assert!(
        cross.statements.is_empty(),
        "cross-engine diff MUST emit zero executable SQL statements"
    );
    assert!(cross
        .warnings
        .iter()
        .any(|w| w.code == "CROSS_ENGINE_REPORT_ONLY"));
    assert!(cross
        .table_diffs
        .iter()
        .any(|t| t.table_name == "orders" && t.kind == TableDiffKind::Added));
}
