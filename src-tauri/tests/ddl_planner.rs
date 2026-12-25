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
