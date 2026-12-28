use rivet_db_lib::api::protocol_v1::{ErrorCode, ValueEnvelopeV2};
use rivet_db_lib::api::schema::{ColumnDraft, MigrationPlanRequest, SchemaDraft};
use rivet_db_lib::commands::mutation::{
    execute_grid_commit_with_policy, execute_remote_grid_commit, ColumnEdit, GridCommitRequest,
    KeyValue, RowChange, SqliteGridTxBackend,
};
use rivet_db_lib::commands::query::{
    execute_sql_write_with_mode, execute_sql_write_with_stores, SqlExecuteWriteRequest,
    SqlWriteMode,
};
use rivet_db_lib::commands::schema::{
    execute_ddl_async, plan_ddl_with_stores, DdlExecuteRequest, DdlPlanStore,
};
use rivet_db_lib::drivers::lease::ConnectionRegistry;
use rivet_db_lib::drivers::mysql::MysqlDriver;
use rivet_db_lib::drivers::postgres::PostgresDriver;
use rivet_db_lib::drivers::sqlite::SqliteDriver;
use rivet_db_lib::drivers::{DriverConnectionConfig, EngineDriver, EngineKind, RivetDriver};
use rivet_db_lib::security::capability::InMemoryCapabilityStore;
use rivet_db_lib::security::sql_guard::QualifiedName;
use rivet_db_lib::storage::audit_store::SqliteAuditStore;
use rivet_db_lib::storage::meta::{Environment, MetaStore, NewConnectionRecord};
use std::sync::Arc;
use tempfile::TempDir;

#[tokio::test]
async fn sqlite_sql_execute_write_guard_and_grid_insert_end_to_end() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("navicat_test.db");
    let meta_path = tmp.path().join("meta.db");

    // Create writable DEV SQLite connection
    let _ = rusqlite::Connection::open(&db_path).unwrap();
    let meta = MetaStore::open(&meta_path).unwrap();
    meta.ensure_connection_with_id(
        "sq-dev",
        NewConnectionRecord {
            name: "Local Navicat Test".into(),
            engine: EngineKind::Sqlite,
            environment: Environment::Dev,
            group_name: None,
            default_schema: None,
            favorite: false,
            sort_order: 0,
            host: None,
            port: None,
            database_name: db_path.to_string_lossy().into_owned(),
            username: None,
            credential_ref: None,
            tls_config_json: "{}".into(),
            ssh_config_json: "{}".into(),
            proxy_config_json: "{}".into(),
            readonly_default: false,
        },
    )
    .unwrap();

    // Verify MetaStore::update_connection bumps generation and updates name
    let updated = meta
        .update_connection(
            "sq-dev",
            NewConnectionRecord {
                name: "Renamed Navicat Test".into(),
                engine: EngineKind::Sqlite,
                environment: Environment::Dev,
                group_name: None,
                default_schema: None,
                favorite: false,
                sort_order: 0,
                host: None,
                port: None,
                database_name: db_path.to_string_lossy().into_owned(),
                username: None,
                credential_ref: None,
                tls_config_json: "{}".into(),
                ssh_config_json: "{}".into(),
                proxy_config_json: "{}".into(),
                readonly_default: false,
            },
        )
        .unwrap();
    assert_eq!(updated.name, "Renamed Navicat Test");
    assert_eq!(updated.conn_generation, 2);

    let audit = SqliteAuditStore::open(&meta_path, 30).unwrap();
    let caps = InMemoryCapabilityStore::new();
    let registry = ConnectionRegistry::new();

    let drv = SqliteDriver::new();
    drv.register_local_path("sq-dev", db_path.clone());
    registry
        .register_with_environment(
            DriverConnectionConfig {
                conn_id: "sq-dev".into(),
                engine: EngineKind::Sqlite,
                host: None,
                port: None,
                database: db_path.to_string_lossy().into_owned(),
                username: None,
                credential_ref: None,
                ephemeral_uri: None,
                read_only: false,
                ..Default::default()
            },
            Environment::Dev,
            Arc::new(EngineDriver::Sqlite(drv)),
        )
        .unwrap();

    // 1. CREATE TABLE via sql_execute_write
    let create_res = execute_sql_write_with_stores(
        "main",
        &registry,
        &caps,
        &audit,
        SqlExecuteWriteRequest {
            conn_id: "sq-dev".into(),
            generation: 1,
            owner_id: "tab-sql".into(),
            sql: "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1)".into(),
            write_capability: None,
            confirmed_target_name: None,
        },
    )
    .await
    .expect("CREATE TABLE must succeed on writable DEV");
    assert!(create_res.is_ddl);

    // 2. Multi-statement injection MUST be rejected fail-closed
    let multi_err = execute_sql_write_with_stores(
        "main",
        &registry,
        &caps,
        &audit,
        SqlExecuteWriteRequest {
            conn_id: "sq-dev".into(),
            generation: 1,
            owner_id: "tab-sql".into(),
            sql: "INSERT INTO items (id, label) VALUES (1, 'a'); DROP TABLE items;".into(),
            write_capability: None,
            confirmed_target_name: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(multi_err.code, ErrorCode::MultiStatementBlocked);

    // 3. Insert new row via grid_commit_tx (`insert: true`)
    let backend = SqliteGridTxBackend::new(db_path.clone());
    let ins_res = execute_grid_commit_with_policy(
        "main",
        false,
        &caps,
        &audit,
        &backend,
        GridCommitRequest {
            conn_id: "sq-dev".into(),
            generation: 1,
            owner_id: "tab-grid".into(),
            table: QualifiedName {
                schema: None,
                name: "items".into(),
            },
            primary_key_columns: vec!["id".into()],
            changes: vec![RowChange {
                primary_key: vec![KeyValue {
                    column: "id".into(),
                    value: ValueEnvelopeV2::Int64 {
                        text: "10".into(),
                        signed: true,
                    },
                }],
                version_column: None,
                expected_version: None,
                expected_values: vec![],
                edits: vec![
                    ColumnEdit {
                        column: "id".into(),
                        value: ValueEnvelopeV2::Int64 {
                            text: "10".into(),
                            signed: true,
                        },
                    },
                    ColumnEdit {
                        column: "label".into(),
                        value: ValueEnvelopeV2::Text {
                            text: "from-grid-insert".into(),
                        },
                    },
                ],
                delete: false,
                insert: true,
            }],
            atomic: true,
            write_capability: String::new(),
        },
    )
    .expect("grid insert must commit");
    assert_eq!(ins_res.committed, 1);
    assert!(ins_res.conflicts.is_empty());

    // 4. Dangerous DELETE without WHERE MUST require exact table name confirmation
    let danger_err = execute_sql_write_with_stores(
        "main",
        &registry,
        &caps,
        &audit,
        SqlExecuteWriteRequest {
            conn_id: "sq-dev".into(),
            generation: 1,
            owner_id: "tab-sql".into(),
            sql: "DELETE FROM items".into(),
            write_capability: None,
            confirmed_target_name: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(danger_err.code, ErrorCode::DangerousSqlConfirmationRequired);

    // Confirming exact table name succeeds
    let confirmed_del = execute_sql_write_with_stores(
        "main",
        &registry,
        &caps,
        &audit,
        SqlExecuteWriteRequest {
            conn_id: "sq-dev".into(),
            generation: 1,
            owner_id: "tab-sql".into(),
            sql: "DELETE FROM items".into(),
            write_capability: None,
            confirmed_target_name: Some("items".into()),
        },
    )
    .await
    .expect("confirmed DELETE must succeed");
    assert_eq!(confirmed_del.rows_affected, 1);
}

#[tokio::test]
async fn live_mysql_ddl_execute_and_grid_insert_commit() {
    let Ok(url) = std::env::var("RIVET_TEST_MYSQL_URL") else {
        eprintln!("[SKIPPED] RIVET_TEST_MYSQL_URL not set");
        return;
    };

    let tmp = TempDir::new().unwrap();
    let meta_path = tmp.path().join("meta_my.db");
    let meta = MetaStore::open(&meta_path).unwrap();
    meta.ensure_connection_with_id(
        "my-live-nav",
        NewConnectionRecord {
            name: "Live MySQL Navicat".into(),
            engine: EngineKind::Mysql,
            environment: Environment::Dev,
            group_name: None,
            default_schema: None,
            favorite: false,
            sort_order: 0,
            host: Some("127.0.0.1".into()),
            port: Some(33306),
            database_name: "rivet_test".into(),
            username: Some("root".into()),
            credential_ref: None,
            tls_config_json: "{}".into(),
            ssh_config_json: "{}".into(),
            proxy_config_json: "{}".into(),
            readonly_default: false,
        },
    )
    .unwrap();

    let audit = SqliteAuditStore::open(&meta_path, 30).unwrap();
    let caps = InMemoryCapabilityStore::new();
    let plans = DdlPlanStore::new();
    let registry = ConnectionRegistry::new();

    let drv = MysqlDriver::new();
    let cfg = DriverConnectionConfig {
        conn_id: "my-live-nav".into(),
        engine: EngineKind::Mysql,
        host: Some("127.0.0.1".into()),
        port: Some(33306),
        database: "rivet_test".into(),
        username: Some("root".into()),
        credential_ref: None,
        ephemeral_uri: Some(url),
        read_only: false,
        ..Default::default()
    };
    drv.connect(cfg.clone()).await.expect("connect live mysql");
    let driver = Arc::new(EngineDriver::Mysql(drv));
    registry
        .register_with_environment(cfg, Environment::Dev, Arc::clone(&driver))
        .unwrap();

    let tbl = format!("rv_nav_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);

    // 1. Plan & execute CREATE TABLE on live MySQL 8.4
    let plan = plan_ddl_with_stores(
        &registry,
        &plans,
        MigrationPlanRequest {
            conn_id: "my-live-nav".into(),
            generation: 1,
            dry_run: true,
            draft: SchemaDraft {
                source_engine: EngineKind::Mysql,
                target_engine: EngineKind::Mysql,
                table: QualifiedName {
                    schema: None,
                    name: tbl.clone(),
                },
                existing_columns: vec![],
                desired_columns: vec![
                    ColumnDraft {
                        name: "id".into(),
                        data_type: "BIGINT".into(),
                        nullable: false,
                        is_primary_key: true,
                        auto_increment: false,
                        default_expr: None,
                        comment: None,
                    },
                    ColumnDraft {
                        name: "title".into(),
                        data_type: "VARCHAR(128)".into(),
                        nullable: false,
                        is_primary_key: false,
                        auto_increment: false,
                        default_expr: None,
                        comment: None,
                    },
                ],
                allow_destructive_drop: false,
                existing_foreign_keys: vec![],
                desired_foreign_keys: vec![],
                existing_indexes: vec![],
                desired_indexes: vec![],
                existing_checks: vec![],
                desired_checks: vec![],
                table_options: Default::default(),
            },
        },
    )
    .expect("plan mysql create table");
    assert!(plan.executable);

    let ddl_res = execute_ddl_async(
        "main",
        &registry,
        &plans,
        &caps,
        &audit,
        DdlExecuteRequest {
            plan_id: plan.plan_id,
            conn_id: "my-live-nav".into(),
            generation: 1,
            owner_id: "tab-schema".into(),
            dry_run: false,
            write_capability: None,
            confirmed_table_name: Some(tbl.clone()),
        },
    )
    .await
    .expect("live MySQL ddl_execute CREATE TABLE");
    assert_eq!(ddl_res.executed_statements, 1);

    // 2. Insert row via execute_remote_grid_commit on live MySQL 8.4
    let grid_res = execute_remote_grid_commit(
        "main",
        EngineKind::Mysql,
        false,
        driver.as_ref(),
        &caps,
        &audit,
        GridCommitRequest {
            conn_id: "my-live-nav".into(),
            generation: 1,
            owner_id: "tab-grid".into(),
            table: QualifiedName {
                schema: None,
                name: tbl.clone(),
            },
            primary_key_columns: vec!["id".into()],
            changes: vec![RowChange {
                primary_key: vec![KeyValue {
                    column: "id".into(),
                    value: ValueEnvelopeV2::Int64 {
                        text: "1871549203847192576".into(),
                        signed: true,
                    },
                }],
                version_column: None,
                expected_version: None,
                expected_values: vec![],
                edits: vec![
                    ColumnEdit {
                        column: "id".into(),
                        value: ValueEnvelopeV2::Int64 {
                            text: "1871549203847192576".into(),
                            signed: true,
                        },
                    },
                    ColumnEdit {
                        column: "title".into(),
                        value: ValueEnvelopeV2::Text {
                            text: "hello-mysql-8.4".into(),
                        },
                    },
                ],
                delete: false,
                insert: true,
            }],
            atomic: true,
            write_capability: String::new(),
        },
    )
    .await
    .expect("live MySQL grid insert");
    assert_eq!(grid_res.committed, 1);

    // 3. Clean up via confirmed DROP TABLE through sql_execute_write
    let drop_res = execute_sql_write_with_stores(
        "main",
        &registry,
        &caps,
        &audit,
        SqlExecuteWriteRequest {
            conn_id: "my-live-nav".into(),
            generation: 1,
            owner_id: "tab-sql".into(),
            sql: format!("DROP TABLE `{tbl}`"),
            write_capability: None,
            confirmed_target_name: Some(tbl),
        },
    )
    .await
    .expect("live MySQL confirmed DROP TABLE");
    assert!(drop_res.is_ddl);
}

#[tokio::test]
async fn live_postgres_ddl_execute_and_grid_insert_commit() {
    let Ok(url) = std::env::var("RIVET_TEST_PG_URL") else {
        eprintln!("[SKIPPED] RIVET_TEST_PG_URL not set");
        return;
    };

    let tmp = TempDir::new().unwrap();
    let meta_path = tmp.path().join("meta_pg.db");
    let meta = MetaStore::open(&meta_path).unwrap();
    meta.ensure_connection_with_id(
        "pg-live-nav",
        NewConnectionRecord {
            name: "Live PG Navicat".into(),
            engine: EngineKind::Postgres,
            environment: Environment::Dev,
            group_name: None,
            default_schema: None,
            favorite: false,
            sort_order: 0,
            host: Some("127.0.0.1".into()),
            port: Some(55432),
            database_name: "rivet_test".into(),
            username: Some("rivet".into()),
            credential_ref: None,
            tls_config_json: "{}".into(),
            ssh_config_json: "{}".into(),
            proxy_config_json: "{}".into(),
            readonly_default: false,
        },
    )
    .unwrap();

    let audit = SqliteAuditStore::open(&meta_path, 30).unwrap();
    let caps = InMemoryCapabilityStore::new();
    let plans = DdlPlanStore::new();
    let registry = ConnectionRegistry::new();

    let drv = PostgresDriver::new();
    let cfg = DriverConnectionConfig {
        conn_id: "pg-live-nav".into(),
        engine: EngineKind::Postgres,
        host: Some("127.0.0.1".into()),
        port: Some(55432),
        database: "rivet_test".into(),
        username: Some("rivet".into()),
        credential_ref: None,
        ephemeral_uri: Some(url),
        read_only: false,
        ..Default::default()
    };
    drv.connect(cfg.clone())
        .await
        .expect("connect live postgres");
    let driver = Arc::new(EngineDriver::Postgres(drv));
    registry
        .register_with_environment(cfg, Environment::Dev, Arc::clone(&driver))
        .unwrap();

    let tbl = format!("rv_nav_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);

    let plan = plan_ddl_with_stores(
        &registry,
        &plans,
        MigrationPlanRequest {
            conn_id: "pg-live-nav".into(),
            generation: 1,
            dry_run: true,
            draft: SchemaDraft {
                source_engine: EngineKind::Postgres,
                target_engine: EngineKind::Postgres,
                table: QualifiedName {
                    schema: None,
                    name: tbl.clone(),
                },
                existing_columns: vec![],
                desired_columns: vec![
                    ColumnDraft {
                        name: "id".into(),
                        data_type: "BIGINT".into(),
                        nullable: false,
                        is_primary_key: true,
                        auto_increment: false,
                        default_expr: None,
                        comment: None,
                    },
                    ColumnDraft {
                        name: "title".into(),
                        data_type: "TEXT".into(),
                        nullable: false,
                        is_primary_key: false,
                        auto_increment: false,
                        default_expr: None,
                        comment: None,
                    },
                ],
                allow_destructive_drop: false,
                existing_foreign_keys: vec![],
                desired_foreign_keys: vec![],
                existing_indexes: vec![],
                desired_indexes: vec![],
                existing_checks: vec![],
                desired_checks: vec![],
                table_options: Default::default(),
            },
        },
    )
    .expect("plan pg create table");

    let ddl_res = execute_ddl_async(
        "main",
        &registry,
        &plans,
        &caps,
        &audit,
        DdlExecuteRequest {
            plan_id: plan.plan_id,
            conn_id: "pg-live-nav".into(),
            generation: 1,
            owner_id: "tab-schema".into(),
            dry_run: false,
            write_capability: None,
            confirmed_table_name: Some(tbl.clone()),
        },
    )
    .await
    .expect("live PG ddl_execute CREATE TABLE");
    assert_eq!(ddl_res.executed_statements, 1);

    let grid_res = execute_remote_grid_commit(
        "main",
        EngineKind::Postgres,
        false,
        driver.as_ref(),
        &caps,
        &audit,
        GridCommitRequest {
            conn_id: "pg-live-nav".into(),
            generation: 1,
            owner_id: "tab-grid".into(),
            table: QualifiedName {
                schema: None,
                name: tbl.clone(),
            },
            primary_key_columns: vec!["id".into()],
            changes: vec![RowChange {
                primary_key: vec![KeyValue {
                    column: "id".into(),
                    value: ValueEnvelopeV2::Int64 {
                        text: "1871549203847192576".into(),
                        signed: true,
                    },
                }],
                version_column: None,
                expected_version: None,
                expected_values: vec![],
                edits: vec![
                    ColumnEdit {
                        column: "id".into(),
                        value: ValueEnvelopeV2::Int64 {
                            text: "1871549203847192576".into(),
                            signed: true,
                        },
                    },
                    ColumnEdit {
                        column: "title".into(),
                        value: ValueEnvelopeV2::Text {
                            text: "hello-pg-16".into(),
                        },
                    },
                ],
                delete: false,
                insert: true,
            }],
            atomic: true,
            write_capability: String::new(),
        },
    )
    .await
    .expect("live PG grid insert");
    assert_eq!(grid_res.committed, 1);

    // Use the same key after a failed script to prove that the first write rolled back.
    let script = |tail: &str| {
        execute_sql_write_with_mode(
            "main",
            &registry,
            &caps,
            &audit,
            SqlExecuteWriteRequest {
                conn_id: "pg-live-nav".into(),
                generation: 1,
                owner_id: "tab-sql".into(),
                sql: format!("INSERT INTO {tbl} VALUES (1, $$a;b$$); {tail}"),
                write_capability: None,
                confirmed_target_name: None,
            },
            SqlWriteMode::Script,
        )
    };
    let failure = script(&format!("INSERT INTO {tbl} VALUES (1, 'duplicate')"))
        .await
        .unwrap_err();
    assert!(failure.message.contains("第 2 条语句"));
    let success = script(&format!("DELETE FROM {tbl} WHERE id = 1"))
        .await
        .unwrap();
    assert_eq!(success.rows_affected, 2);

    let drop_res = execute_sql_write_with_stores(
        "main",
        &registry,
        &caps,
        &audit,
        SqlExecuteWriteRequest {
            conn_id: "pg-live-nav".into(),
            generation: 1,
            owner_id: "tab-sql".into(),
            sql: format!("DROP TABLE \"{tbl}\""),
            write_capability: None,
            confirmed_target_name: Some(tbl),
        },
    )
    .await
    .expect("live PG confirmed DROP TABLE");
    assert!(drop_res.is_ddl);
}
