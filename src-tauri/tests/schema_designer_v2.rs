use rivet_db_lib::api::protocol_v1::ErrorCode;
use rivet_db_lib::api::schema::{
    CheckConstraintDraft, ColumnDraft, IndexDraft, MigrationPlanRequest, SchemaDraft,
    TableOptionsDraft,
};
use rivet_db_lib::commands::schema::{
    execute_ddl_with_stores, plan_ddl_with_stores, DdlExecuteRequest, DdlPlanStore,
};
use rivet_db_lib::drivers::lease::ConnectionRegistry;
use rivet_db_lib::drivers::sqlite::SqliteDriver;
use rivet_db_lib::drivers::{DriverConnectionConfig, EngineDriver, EngineKind, ForeignKeyMeta};
use rivet_db_lib::schema::planner::plan_ddl_migration;
use rivet_db_lib::security::capability::{
    CapabilityScope, CapabilityStore, InMemoryCapabilityStore, ReauthToken, UnlockRequest,
};
use rivet_db_lib::security::sql_guard::QualifiedName;
use rivet_db_lib::sqlite::ensure_sample_ecommerce_tables;
use rivet_db_lib::storage::audit_store::SqliteAuditStore;
use rivet_db_lib::storage::meta::Environment;
use std::sync::Arc;
use std::time::Duration;
use tempfile::tempdir;

fn col(name: &str, data_type: &str, nullable: bool, pk: bool) -> ColumnDraft {
    ColumnDraft {
        name: name.into(),
        data_type: data_type.into(),
        nullable,
        is_primary_key: pk,
        auto_increment: false,
        default_expr: None,
        comment: None,
    }
}

#[test]
fn p0e_three_engine_planner_supports_composite_pk_indexes_unique_checks_fks_and_options() {
    let base_cols = vec![
        col("tenant_id", "BIGINT", false, true),
        col("order_id", "BIGINT", false, true),
        col("user_id", "BIGINT", false, false),
        col("sku", "VARCHAR(64)", false, false),
        col("amount", "DECIMAL(18,2)", false, false),
    ];
    let indexes = vec![
        IndexDraft {
            name: "uq_tenant_sku".into(),
            columns: vec!["tenant_id".into(), "sku".into()],
            unique: true,
            method: Some("btree".into()),
            where_clause: None,
        },
        IndexDraft {
            name: "idx_amount".into(),
            columns: vec!["amount".into()],
            unique: false,
            method: None,
            where_clause: Some("amount > 0".into()),
        },
    ];
    let checks = vec![CheckConstraintDraft {
        name: "chk_amount_non_neg".into(),
        expression: "amount >= 0".into(),
    }];
    let fks = vec![ForeignKeyMeta {
        constraint_id: Some(1),
        seq: 0,
        from_column: "user_id".into(),
        to_table: "users".into(),
        to_column: "id".into(),
        on_delete: Some("CASCADE".into()),
        on_update: Some("RESTRICT".into()),
    }];

    // 1. PostgreSQL CREATE TABLE + composite PK + CHECK + FK + UNIQUE/partial indexes + table comment
    let pg_plan = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "pg-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Postgres,
            target_engine: EngineKind::Postgres,
            table: QualifiedName {
                schema: Some("public".into()),
                name: "tenant_orders".into(),
            },
            existing_columns: vec![],
            desired_columns: base_cols.clone(),
            existing_foreign_keys: vec![],
            desired_foreign_keys: fks.clone(),
            existing_indexes: vec![],
            desired_indexes: indexes.clone(),
            existing_checks: vec![],
            desired_checks: checks.clone(),
            table_options: TableOptionsDraft {
                comment: Some("Multi-tenant order ledger".into()),
                charset: None,
                collation: None,
            },
            allow_destructive_drop: false,
        },
    })
    .unwrap();
    assert!(pg_plan.executable);
    assert!(pg_plan.statements[0]
        .sql
        .contains("PRIMARY KEY (\"tenant_id\", \"order_id\")"));
    assert!(pg_plan.statements[0]
        .sql
        .contains("CONSTRAINT \"chk_amount_non_neg\" CHECK (amount >= 0)"));
    assert!(pg_plan.statements[0]
        .sql
        .contains("ON DELETE CASCADE ON UPDATE RESTRICT"));
    assert!(pg_plan
        .statements
        .iter()
        .any(|s| s.sql.contains("CREATE UNIQUE INDEX \"uq_tenant_sku\"")));
    assert!(pg_plan
        .statements
        .iter()
        .any(|s| s.sql.contains("WHERE amount > 0")));
    assert!(pg_plan.statements.iter().any(|s| s
        .sql
        .contains("COMMENT ON TABLE \"public\".\"tenant_orders\"")));
    assert!(pg_plan.diff_summary.len() >= 4);

    // 2. MySQL CREATE TABLE + UNIQUE KEY + CHECK + charset/collation/comment
    let my_plan = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "my-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Mysql,
            target_engine: EngineKind::Mysql,
            table: QualifiedName {
                schema: Some("shop".into()),
                name: "tenant_orders".into(),
            },
            existing_columns: vec![],
            desired_columns: base_cols.clone(),
            existing_foreign_keys: vec![],
            desired_foreign_keys: fks.clone(),
            existing_indexes: vec![],
            desired_indexes: indexes.clone(),
            existing_checks: vec![],
            desired_checks: checks.clone(),
            table_options: TableOptionsDraft {
                comment: Some("Tenant orders".into()),
                charset: Some("utf8mb4".into()),
                collation: Some("utf8mb4_unicode_ci".into()),
            },
            allow_destructive_drop: false,
        },
    })
    .unwrap();
    assert!(my_plan.executable);
    let my_sql = &my_plan.statements[0].sql;
    assert!(my_sql.contains("PRIMARY KEY (`tenant_id`, `order_id`)"));
    assert!(my_sql.contains("UNIQUE KEY `uq_tenant_sku` (`tenant_id`, `sku`)"));
    assert!(my_sql.contains("CONSTRAINT `chk_amount_non_neg` CHECK (amount >= 0)"));
    assert!(my_sql
        .contains("DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Tenant orders'"));

    // 3. Invalid CHECK injection or index referencing non-existent column rejected fail-closed
    let bad_chk = plan_ddl_migration(&MigrationPlanRequest {
        conn_id: "pg-1".into(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Postgres,
            target_engine: EngineKind::Postgres,
            table: QualifiedName {
                schema: None,
                name: "t".into(),
            },
            existing_columns: vec![],
            desired_columns: vec![col("id", "BIGINT", false, true)],
            existing_foreign_keys: vec![],
            desired_foreign_keys: vec![],
            existing_indexes: vec![],
            desired_indexes: vec![],
            existing_checks: vec![],
            desired_checks: vec![CheckConstraintDraft {
                name: "chk_bad".into(),
                expression: "id > 0; DROP TABLE users".into(),
            }],
            table_options: Default::default(),
            allow_destructive_drop: false,
        },
    })
    .unwrap_err();
    assert_eq!(bad_chk.code, ErrorCode::MigrationInvalid);
}

#[test]
fn p0e_sqlite_end_to_end_create_with_constraints_failure_retains_plan_audit_and_recovery_steps() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("p0e_schema.db");
    let meta_path = dir.path().join("rivet_meta.db");
    ensure_sample_ecommerce_tables(&db_path).unwrap();

    let registry = ConnectionRegistry::new();
    let drv = SqliteDriver::new();
    drv.register_local_path("sq-prod", db_path.clone());
    let lease = registry
        .register_with_environment(
            DriverConnectionConfig {
                conn_id: "sq-prod".into(),
                engine: EngineKind::Sqlite,
                database: db_path.to_string_lossy().into_owned(),
                read_only: true,
                ..Default::default()
            },
            Environment::Prod,
            Arc::new(EngineDriver::Sqlite(drv)),
        )
        .unwrap();

    let plans = DdlPlanStore::new();
    let caps = InMemoryCapabilityStore::new();
    let audit = SqliteAuditStore::open(&meta_path, 30).unwrap();

    // 1. Plan CREATE TABLE with composite PK + CHECK + FK + UNIQUE INDEX; verify binding metadata
    let req = MigrationPlanRequest {
        conn_id: lease.conn_id.clone(),
        generation: lease.generation.0,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Sqlite,
            target_engine: EngineKind::Sqlite,
            table: QualifiedName {
                schema: Some("main".into()),
                name: "coupons".into(),
            },
            existing_columns: vec![],
            desired_columns: vec![
                col("tenant_id", "INTEGER", false, true),
                col("code", "TEXT", false, true),
                col("user_id", "INTEGER", false, false),
                col("discount", "INTEGER", false, false),
            ],
            existing_foreign_keys: vec![],
            desired_foreign_keys: vec![ForeignKeyMeta {
                constraint_id: Some(1),
                seq: 0,
                from_column: "user_id".into(),
                to_table: "users".into(),
                to_column: "id".into(),
                on_delete: Some("CASCADE".into()),
                on_update: Some("NO ACTION".into()),
            }],
            existing_indexes: vec![],
            desired_indexes: vec![IndexDraft {
                name: "uq_coupons_code_user".into(),
                columns: vec!["code".into(), "user_id".into()],
                unique: true,
                method: None,
                where_clause: None,
            }],
            existing_checks: vec![],
            desired_checks: vec![CheckConstraintDraft {
                name: "chk_discount_pos".into(),
                expression: "discount > 0".into(),
            }],
            table_options: Default::default(),
            allow_destructive_drop: false,
        },
    };
    let plan = plan_ddl_with_stores(&registry, &plans, req).unwrap();
    assert!(plan.executable);
    assert_eq!(plan.conn_id.as_deref(), Some("sq-prod"));
    assert_eq!(plan.generation, Some(1));
    assert!(plan.schema_hash.is_some());
    assert_eq!(plan.ttl_seconds, 600);
    assert!(plan.expires_at_epoch_ms.is_some());

    // 2. Attempting execution without PROD WriteCapability fails AND RETAINS the plan with recoverySteps!
    let no_cap_err = execute_ddl_with_stores(
        "main",
        &registry,
        &plans,
        &caps,
        &audit,
        DdlExecuteRequest {
            plan_id: plan.plan_id.clone(),
            conn_id: lease.conn_id.clone(),
            generation: 1,
            owner_id: "tab-schema".into(),
            dry_run: false,
            write_capability: None,
            confirmed_table_name: Some("coupons".into()),
        },
    )
    .unwrap_err();
    assert_eq!(no_cap_err.code, ErrorCode::Forbidden);
    assert!(
        plans.contains_plan(&plan.plan_id),
        "failed pre-check MUST retain plan"
    );
    let details = no_cap_err
        .details
        .expect("failure must include recovery details");
    assert_eq!(details["planRetained"], true);
    assert!(!details["recoverySteps"].as_array().unwrap().is_empty());

    // 3. After PROD unlock, retrying the SAME retained plan_id succeeds and creates table + index!
    let ddl_cap = caps
        .issue(UnlockRequest {
            conn_id: lease.conn_id.clone(),
            generation: lease.generation,
            owner_id: "tab-schema".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                ddl: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(60),
            reason: "p0e create coupons".into(),
            ticket: "CHG-P0E-1".into(),
            reauth_token: ReauthToken::new("ok"),
        })
        .unwrap();

    let ok = execute_ddl_with_stores(
        "main",
        &registry,
        &plans,
        &caps,
        &audit,
        DdlExecuteRequest {
            plan_id: plan.plan_id.clone(),
            conn_id: lease.conn_id.clone(),
            generation: 1,
            owner_id: "tab-schema".into(),
            dry_run: false,
            write_capability: Some(ddl_cap.token_id.clone()),
            confirmed_table_name: Some("coupons".into()),
        },
    )
    .unwrap();
    assert_eq!(ok.executed_statements, 2); // CREATE TABLE + CREATE UNIQUE INDEX
    assert!(
        !plans.contains_plan(&plan.plan_id),
        "committed plan must be consumed"
    );

    // 4. Plan destructive DROP INDEX -> requires exact table confirmation; when DB execution fails, plan + failed audit are retained
    let bad_drop_plan = plan_ddl_with_stores(
        &registry,
        &plans,
        MigrationPlanRequest {
            conn_id: lease.conn_id.clone(),
            generation: 1,
            dry_run: true,
            draft: SchemaDraft {
                source_engine: EngineKind::Sqlite,
                target_engine: EngineKind::Sqlite,
                table: QualifiedName {
                    schema: Some("main".into()),
                    name: "coupons".into(),
                },
                existing_columns: vec![
                    col("tenant_id", "INTEGER", false, true),
                    col("code", "TEXT", false, true),
                    col("user_id", "INTEGER", false, false),
                    col("discount", "INTEGER", false, false),
                ],
                desired_columns: vec![
                    col("tenant_id", "INTEGER", false, true),
                    col("code", "TEXT", false, true),
                    col("user_id", "INTEGER", false, false),
                    col("discount", "INTEGER", false, false),
                ],
                existing_foreign_keys: vec![],
                desired_foreign_keys: vec![],
                existing_indexes: vec![IndexDraft {
                    name: "idx_nonexistent_for_failure_test".into(),
                    columns: vec!["discount".into()],
                    unique: false,
                    method: None,
                    where_clause: None,
                }],
                desired_indexes: vec![],
                existing_checks: vec![],
                desired_checks: vec![],
                table_options: Default::default(),
                allow_destructive_drop: true,
            },
        },
    )
    .unwrap();

    // Missing table name confirmation blocked & retains plan
    let confirm_err = execute_ddl_with_stores(
        "main",
        &registry,
        &plans,
        &caps,
        &audit,
        DdlExecuteRequest {
            plan_id: bad_drop_plan.plan_id.clone(),
            conn_id: lease.conn_id.clone(),
            generation: 1,
            owner_id: "tab-schema".into(),
            dry_run: false,
            write_capability: Some(ddl_cap.token_id.clone()),
            confirmed_table_name: Some("wrong_name".into()),
        },
    )
    .unwrap_err();
    assert_eq!(
        confirm_err.code,
        ErrorCode::DangerousSqlConfirmationRequired
    );
    assert!(plans.contains_plan(&bad_drop_plan.plan_id));

    // Confirm with exact table name -> SQLite DROP INDEX fails (index doesn't exist) -> plan retained + audit failed + recoverySteps!
    let exec_fail = execute_ddl_with_stores(
        "main",
        &registry,
        &plans,
        &caps,
        &audit,
        DdlExecuteRequest {
            plan_id: bad_drop_plan.plan_id.clone(),
            conn_id: lease.conn_id,
            generation: 1,
            owner_id: "tab-schema".into(),
            dry_run: false,
            write_capability: Some(ddl_cap.token_id),
            confirmed_table_name: Some("coupons".into()),
        },
    )
    .unwrap_err();
    assert_eq!(exec_fail.code, ErrorCode::MigrationInvalid);
    assert!(
        plans.contains_plan(&bad_drop_plan.plan_id),
        "failed DB execution MUST retain plan for inspection/retry"
    );
    let fail_details = exec_fail
        .details
        .expect("failed execution must return details");
    let failed_audit_id = fail_details["auditId"].as_str().unwrap();
    assert_eq!(
        audit.record_status(failed_audit_id).unwrap().as_deref(),
        Some("failed")
    );
    assert_eq!(fail_details["planRetained"], true);
    assert!(!fail_details["recoverySteps"].as_array().unwrap().is_empty());
}
