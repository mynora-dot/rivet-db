use rivet_db_lib::api::protocol_v1::{ErrorCode, ValueEnvelopeV2};
use rivet_db_lib::api::schema::{ColumnDraft, MigrationPlanRequest, SchemaDraft};
use rivet_db_lib::api::transfer::{
    ConflictMode, CsvImportOptions, ExportFormat, ExportMaskMode, ExportRequest, ImportFormat,
    ImportRequest,
};
use rivet_db_lib::commands::schema::{
    execute_ddl_with_stores, plan_ddl_with_stores, DdlExecuteRequest, DdlPlanStore,
};
use rivet_db_lib::commands::transfer::{
    execute_csv_import, stream_sqlite_export_to_atomic_file, SqliteImportBackend,
};
use rivet_db_lib::drivers::lease::{ConnectionRegistry, GenerationReason};
use rivet_db_lib::drivers::sqlite::SqliteDriver;
use rivet_db_lib::drivers::{
    ColumnMeta, ConnectionGeneration, ConnectionLease, DriverConnectionConfig, EngineDriver,
    EngineKind,
};
use rivet_db_lib::security::capability::{
    CapabilityScope, CapabilityStore, InMemoryCapabilityStore, ReauthToken, UnlockRequest,
};
use rivet_db_lib::security::masking::{
    DefaultMaskingPolicy, MaskAction, MaskingContext, MaskingPolicy, OwnedRow,
};
use rivet_db_lib::security::sql_guard::QualifiedName;
use rivet_db_lib::storage::audit_store::SqliteAuditStore;
use rivet_db_lib::storage::meta::{Environment, MetaStore, NewConnectionRecord};
use rivet_db_lib::storage::paths::ScopedFileRegistry;
use rivet_db_lib::tasks::{AclPolicy, TaskManager};
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;
use tempfile::tempdir;

#[test]
fn cascading_revocation_cancels_tasks_revokes_capabilities_and_clears_pii_reveals() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("app.db");
    let _ = rusqlite::Connection::open(&db_path).unwrap();

    let manager = Arc::new(TaskManager::new(db_path.clone(), AclPolicy::default()));
    let registry = Arc::new(ConnectionRegistry::new());
    let capabilities: Arc<dyn CapabilityStore> = Arc::new(InMemoryCapabilityStore::new());
    let masking = Arc::new(DefaultMaskingPolicy::new());

    {
        let mgr_ref = Arc::clone(&manager);
        let cap_ref = Arc::clone(&capabilities);
        let mask_ref = Arc::clone(&masking);
        registry.on_revoke(Arc::new(move |conn_id, gen, reason| {
            mgr_ref.cancel_connection_tasks(
                conn_id,
                gen.0,
                &format!("connection revoked: {reason:?}"),
            );
            cap_ref.revoke(conn_id, gen);
            mask_ref.revoke_conn_reveals(conn_id);
        }));
    }

    let driver = SqliteDriver::new();
    driver.register_local_path("conn-prod", db_path.clone());
    let lease = registry
        .register(
            DriverConnectionConfig {
                conn_id: "conn-prod".into(),
                engine: EngineKind::Sqlite,
                host: None,
                port: None,
                database: db_path.to_string_lossy().into_owned(),
                username: None,
                credential_ref: None,
                ephemeral_uri: None,
                read_only: true,
                ..Default::default()
            },
            Arc::new(EngineDriver::Sqlite(driver)),
        )
        .unwrap();

    let cap = capabilities
        .issue(UnlockRequest {
            conn_id: "conn-prod".into(),
            generation: lease.generation,
            owner_id: "tab-1".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                grid_write: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(60),
            reason: "runtime wiring test".into(),
            ticket: "CHG-2026-999".into(),
            reauth_token: ReauthToken::new("ok-reauth"),
        })
        .unwrap();
    let reveal_token = masking
        .issue_grid_reveal(
            "conn-prod",
            Some("users".into()),
            "1",
            "tab-1",
            Duration::from_secs(60),
        )
        .unwrap();

    let next_gen = registry
        .bump_generation("conn-prod", GenerationReason::Reconnect)
        .unwrap();
    assert_eq!(next_gen.0, 2);

    assert!(capabilities
        .verify_token(
            &cap.token_id,
            &ConnectionLease {
                conn_id: "conn-prod".into(),
                generation: ConnectionGeneration(1),
            },
            "tab-1",
            "main",
            CapabilityScope {
                grid_write: true,
                ..Default::default()
            },
        )
        .is_err());

    let mask_err = masking
        .apply(
            &MaskingContext {
                conn_id: "conn-prod".into(),
                table_name: Some("users".into()),
                row_key: Some("1".into()),
                owner_id: "tab-1".into(),
                action: MaskAction::Grid,
                reveal_token: Some(reveal_token),
                export_unmasked_authorized: false,
            },
            OwnedRow {
                columns: vec![ColumnMeta {
                    name: "email".into(),
                    data_type: "TEXT".into(),
                    nullable: false,
                    is_primary_key: false,
                }],
                cells: vec![ValueEnvelopeV2::Text {
                    text: "ceo@acme.cn".into(),
                }],
            },
        )
        .unwrap_err();
    assert!(mask_err.to_string().contains("revoked"));
}

#[test]
fn r2_04_r2_05_ddl_plan_binding_dry_run_rejection_drift_and_failed_audit_status() {
    let dir = tempdir().unwrap();
    let data_db = dir.path().join("ddl_target.db");
    let meta_db = dir.path().join("rivet_meta.db");
    let _ = rusqlite::Connection::open(&data_db).unwrap();

    let export_dir = dir.path().join("exports");
    std::fs::create_dir_all(export_dir.join("staged-imports")).unwrap();
    let scoped = ScopedFileRegistry::new();
    let handle = scoped
        .register_under(&export_dir, Path::new("report.csv"))
        .expect("register scoped export file");
    assert!(handle.starts_with("scoped-file-"));
    assert!(scoped.resolve_handle(&handle).is_ok());

    let bad_path = scoped
        .register_under(&export_dir, Path::new("../escape.csv"))
        .unwrap_err();
    assert_eq!(bad_path.code, ErrorCode::ExportPathDenied);
    scoped.revoke(&handle);
    assert_eq!(
        scoped.resolve_handle(&handle).unwrap_err().code,
        ErrorCode::ExportPathDenied
    );

    let meta = MetaStore::open(&meta_db).unwrap();
    let saved = meta
        .insert_connection(NewConnectionRecord {
            name: "SQLite DDL".into(),
            engine: EngineKind::Sqlite,
            environment: Environment::Prod,
            group_name: None,
            default_schema: None,
            favorite: false,
            sort_order: 0,
            host: None,
            port: None,
            database_name: data_db.to_string_lossy().into_owned(),
            username: None,
            credential_ref: None,
            tls_config_json: "{}".into(),
            ssh_config_json: "{}".into(),
            proxy_config_json: "{}".into(),
            readonly_default: true,
        })
        .unwrap();

    let registry = ConnectionRegistry::new();
    let driver = SqliteDriver::new();
    driver.register_local_path(&saved.id, data_db.clone());
    registry
        .register(
            DriverConnectionConfig {
                conn_id: saved.id.clone(),
                engine: EngineKind::Sqlite,
                host: None,
                port: None,
                database: data_db.to_string_lossy().into_owned(),
                username: None,
                credential_ref: None,
                ephemeral_uri: None,
                read_only: true,
                ..Default::default()
            },
            Arc::new(EngineDriver::Sqlite(driver)),
        )
        .unwrap();

    let plans = DdlPlanStore::new();
    let cap_store = InMemoryCapabilityStore::new();
    let audit_store = SqliteAuditStore::open(&meta_db, 30).unwrap();

    let plan_req = MigrationPlanRequest {
        conn_id: saved.id.clone(),
        generation: 1,
        dry_run: true,
        draft: SchemaDraft {
            source_engine: EngineKind::Sqlite,
            target_engine: EngineKind::Sqlite,
            table: QualifiedName {
                schema: None,
                name: "invoices".into(),
            },
            existing_columns: vec![],
            desired_columns: vec![
                ColumnDraft {
                    name: "id".into(),
                    data_type: "INTEGER".into(),
                    nullable: false,
                    is_primary_key: true,
                    auto_increment: true,
                    default_expr: None,
                    comment: None,
                },
                ColumnDraft {
                    name: "amount_text".into(),
                    data_type: "TEXT".into(),
                    nullable: false,
                    is_primary_key: false,
                    auto_increment: false,
                    default_expr: Some("'0.00'".into()),
                    comment: None,
                },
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
    };

    let planned = plan_ddl_with_stores(&registry, &plans, plan_req.clone()).unwrap();

    // R2-04: ddl_execute MUST reject dry_run=true!
    let dry_err = execute_ddl_with_stores(
        "main",
        &registry,
        &plans,
        &cap_store,
        &audit_store,
        DdlExecuteRequest {
            plan_id: planned.plan_id.clone(),
            conn_id: saved.id.clone(),
            generation: 1,
            owner_id: "tab-schema".into(),
            dry_run: true,
            write_capability: None,
            confirmed_table_name: None,
        },
    )
    .unwrap_err();
    assert_eq!(dry_err.code, ErrorCode::InvalidRequest);

    let ddl_cap = cap_store
        .issue(UnlockRequest {
            conn_id: saved.id.clone(),
            generation: ConnectionGeneration(1),
            owner_id: "tab-schema".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                ddl: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(60),
            reason: "create invoices table".into(),
            ticket: "CHG-2026-888".into(),
            reauth_token: ReauthToken::new("ok-reauth"),
        })
        .unwrap();

    // Execute exact reviewed plan_id
    let exec_ok = execute_ddl_with_stores(
        "main",
        &registry,
        &plans,
        &cap_store,
        &audit_store,
        DdlExecuteRequest {
            plan_id: planned.plan_id.clone(),
            conn_id: saved.id.clone(),
            generation: 1,
            owner_id: "tab-schema".into(),
            dry_run: false,
            write_capability: Some(ddl_cap.token_id.clone()),
            confirmed_table_name: None,
        },
    )
    .expect("DDL execution with exact reviewed planId should succeed");
    assert_eq!(exec_ok.executed_statements, 1);
    assert_eq!(exec_ok.plan_id, planned.plan_id);
    assert_eq!(
        audit_store
            .record_status(&exec_ok.audit_id)
            .unwrap()
            .as_deref(),
        Some("committed")
    );

    // R2-04: Reusing already-consumed plan_id MUST fail with MIGRATION_INVALID
    let replay_err = execute_ddl_with_stores(
        "main",
        &registry,
        &plans,
        &cap_store,
        &audit_store,
        DdlExecuteRequest {
            plan_id: planned.plan_id,
            conn_id: saved.id.clone(),
            generation: 1,
            owner_id: "tab-schema".into(),
            dry_run: false,
            write_capability: Some(ddl_cap.token_id.clone()),
            confirmed_table_name: None,
        },
    )
    .unwrap_err();
    assert_eq!(replay_err.code, ErrorCode::MigrationInvalid);

    // R2-05: Duplicate CREATE TABLE fails SQLite execution -> audit record MUST transition to 'failed' (NEVER left 'pending'!)
    let dup_plan = plan_ddl_with_stores(&registry, &plans, plan_req).unwrap();
    let before_count = audit_store.count_records().unwrap();
    let dup_err = execute_ddl_with_stores(
        "main",
        &registry,
        &plans,
        &cap_store,
        &audit_store,
        DdlExecuteRequest {
            plan_id: dup_plan.plan_id,
            conn_id: saved.id,
            generation: 1,
            owner_id: "tab-schema".into(),
            dry_run: false,
            write_capability: Some(ddl_cap.token_id),
            confirmed_table_name: None,
        },
    )
    .unwrap_err();
    assert_eq!(dup_err.code, ErrorCode::MigrationInvalid);
    assert_eq!(audit_store.count_records().unwrap(), before_count + 1);
    // Verify ZERO records in `audit_records` are stuck in `pending`!
    let meta_conn = rusqlite::Connection::open(&meta_db).unwrap();
    let pending_cnt: i64 = meta_conn
        .query_row(
            "SELECT COUNT(*) FROM audit_records WHERE status = 'pending'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        pending_cnt, 0,
        "failed DDL execution MUST transition audit record from pending -> failed"
    );
}

#[test]
fn r2_10_empty_table_streaming_export_preserves_csv_header_and_r2_11_sqlite_upsert_counts_inserts_accurately(
) {
    let dir = tempdir().unwrap();
    let data_db = dir.path().join("transfer_r2.db");
    let export_dir = dir.path().join("exports");
    std::fs::create_dir_all(export_dir.join("staged-imports")).unwrap();

    {
        let conn = rusqlite::Connection::open(&data_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE empty_users (id INTEGER PRIMARY KEY, email TEXT);
             CREATE TABLE upsert_demo (id INTEGER PRIMARY KEY, note TEXT);
             INSERT INTO upsert_demo VALUES (1, 'old');",
        )
        .unwrap();
    }

    let cap_store = InMemoryCapabilityStore::new();
    let masking = DefaultMaskingPolicy::new();

    // R2-10: Streaming export on 0-row table MUST still write full CSV header!
    let exp_res = stream_sqlite_export_to_atomic_file(
        "main",
        &data_db,
        &export_dir,
        &cap_store,
        &masking,
        &ExportRequest {
            task_id: None,
            conn_id: "sq-1".into(),
            generation: 1,
            owner_id: "tab-1".into(),
            table: QualifiedName {
                schema: None,
                name: "empty_users".into(),
            },
            sql: None,
            destination_handle: "empty.csv".into(),
            format: ExportFormat::Csv,
            mask_mode: ExportMaskMode::Masked,
            write_capability: None,
            include_utf8_bom: false,
            csv_null_token: "\\N".into(),
        },
        &AtomicBool::new(false),
    )
    .expect("empty table streaming CSV export should succeed");
    assert_eq!(exp_res.rows_written, 0);
    assert_eq!(
        std::fs::read_to_string(export_dir.join("empty.csv")).unwrap(),
        "id,email\r\n"
    );

    // R2-11: SQLite UPSERT with 1 existing row (id=1) + 1 new row (id=2) + \N SQL NULL!
    let import_cap = cap_store
        .issue(UnlockRequest {
            conn_id: "sq-1".into(),
            generation: ConnectionGeneration(1),
            owner_id: "tab-1".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                import: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(60),
            reason: "r2 upsert count test".into(),
            ticket: "CHG-2026-R211".into(),
            reauth_token: ReauthToken::new("ok-reauth"),
        })
        .unwrap();

    let backend = SqliteImportBackend::new(&data_db);
    let csv = b"id,note\n1,updated\n2,\\N\n";
    let imp_res = execute_csv_import(
        "main",
        EngineKind::Sqlite,
        &["id".into(), "note".into()],
        &cap_store,
        &backend,
        &csv[..],
        &ImportRequest {
            task_id: None,
            conn_id: "sq-1".into(),
            generation: 1,
            owner_id: "tab-1".into(),
            table: QualifiedName {
                schema: None,
                name: "upsert_demo".into(),
            },
            format: ImportFormat::Csv,
            source_handle: "scoped://demo.csv".into(),
            conflict: ConflictMode::Upsert,
            primary_key_columns: vec!["id".into()],
            options: CsvImportOptions {
                literal_null_as_sql_null: false,
                null_tokens: vec!["\\N".into()],
                delimiter: b',',
                batch_size: 500,
            },
            write_capability: import_cap.token_id,
        },
        &AtomicBool::new(false),
    )
    .expect("sqlite upsert import should succeed");
    assert_eq!(imp_res.imported, 1, "new row must count as imported=1");
    assert_eq!(imp_res.updated, 1, "existing row must count as updated=1");

    // Verify row 2 stored genuine SQL NULL (not literal string "\\N")
    let conn = rusqlite::Connection::open(&data_db).unwrap();
    let note2: Option<String> = conn
        .query_row("SELECT note FROM upsert_demo WHERE id = 2", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(note2, None, "\\N must round-trip back to SQL NULL");
}

#[test]
fn p0_b_ddl_detects_concurrent_schema_drift_under_external_write_lock() {
    let dir = tempdir().unwrap();
    let data_db = dir.path().join("ddl_toctou.db");
    let meta_db = dir.path().join("ddl_toctou_meta.db");

    {
        let conn = rusqlite::Connection::open(&data_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE accounts (id INTEGER PRIMARY KEY, amount_text TEXT NOT NULL);",
        )
        .unwrap();
    }

    let meta = MetaStore::open(&meta_db).unwrap();
    let saved = meta
        .insert_connection(NewConnectionRecord {
            name: "DDL TOCTOU DB".into(),
            engine: EngineKind::Sqlite,
            environment: Environment::Prod,
            group_name: None,
            default_schema: None,
            favorite: false,
            sort_order: 0,
            host: None,
            port: None,
            database_name: data_db.to_string_lossy().into_owned(),
            username: None,
            credential_ref: None,
            tls_config_json: "{}".into(),
            ssh_config_json: "{}".into(),
            proxy_config_json: "{}".into(),
            readonly_default: true,
        })
        .unwrap();

    let registry = Arc::new(ConnectionRegistry::new());
    let sqlite_drv = SqliteDriver::new();
    sqlite_drv.register_local_path(&saved.id, data_db.clone());
    registry
        .register_with_environment(
            DriverConnectionConfig {
                conn_id: saved.id.clone(),
                engine: EngineKind::Sqlite,
                host: None,
                port: None,
                database: data_db.to_string_lossy().into_owned(),
                username: None,
                credential_ref: None,
                ephemeral_uri: None,
                read_only: true,
                ..Default::default()
            },
            Environment::Prod,
            Arc::new(EngineDriver::Sqlite(sqlite_drv)),
        )
        .unwrap();

    let plans = Arc::new(DdlPlanStore::new());
    let cap_store = Arc::new(InMemoryCapabilityStore::new());
    let audit_store = Arc::new(SqliteAuditStore::open(&meta_db, 30).unwrap());

    let ddl_cap = cap_store
        .issue(UnlockRequest {
            conn_id: saved.id.clone(),
            generation: ConnectionGeneration(1),
            owner_id: "tab-ddl".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                ddl: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(60),
            reason: "toctou test".into(),
            ticket: "CHG-2026-P0B".into(),
            reauth_token: ReauthToken::new("ok-reauth"),
        })
        .unwrap();

    let existing_cols = vec![
        ColumnDraft {
            name: "id".into(),
            data_type: "INTEGER".into(),
            nullable: false,
            is_primary_key: true,
            auto_increment: false,
            default_expr: None,
            comment: None,
        },
        ColumnDraft {
            name: "amount_text".into(),
            data_type: "TEXT".into(),
            nullable: false,
            is_primary_key: false,
            auto_increment: false,
            default_expr: None,
            comment: None,
        },
    ];
    let mut desired_cols = existing_cols.clone();
    desired_cols.push(ColumnDraft {
        name: "local_col".into(),
        data_type: "TEXT".into(),
        nullable: true,
        is_primary_key: false,
        auto_increment: false,
        default_expr: None,
        comment: None,
    });

    let plan = plan_ddl_with_stores(
        &registry,
        &plans,
        MigrationPlanRequest {
            conn_id: saved.id.clone(),
            generation: 1,
            dry_run: true,
            draft: SchemaDraft {
                source_engine: EngineKind::Sqlite,
                target_engine: EngineKind::Sqlite,
                table: QualifiedName {
                    schema: None,
                    name: "accounts".into(),
                },
                existing_columns: existing_cols,
                desired_columns: desired_cols,
                existing_foreign_keys: vec![],
                desired_foreign_keys: vec![],
                existing_indexes: vec![],
                desired_indexes: vec![],
                existing_checks: vec![],
                desired_checks: vec![],
                table_options: Default::default(),
                allow_destructive_drop: false,
            },
        },
    )
    .expect("plan should succeed");

    // External connection acquires exclusive write lock and alters schema BEFORE committing!
    let ext_conn = rusqlite::Connection::open(&data_db).unwrap();
    ext_conn
        .execute_batch(
            "BEGIN IMMEDIATE;
             ALTER TABLE accounts ADD COLUMN external_col TEXT;",
        )
        .unwrap();

    let reg_ref = Arc::clone(&registry);
    let plans_ref = Arc::clone(&plans);
    let cap_ref = Arc::clone(&cap_store);
    let audit_ref = Arc::clone(&audit_store);
    let conn_id_clone = saved.id.clone();
    let plan_id_clone = plan.plan_id.clone();
    let token_clone = ddl_cap.token_id.clone();

    let handle = std::thread::spawn(move || {
        execute_ddl_with_stores(
            "main",
            &reg_ref,
            &plans_ref,
            cap_ref.as_ref(),
            audit_ref.as_ref(),
            DdlExecuteRequest {
                plan_id: plan_id_clone,
                conn_id: conn_id_clone,
                generation: 1,
                owner_id: "tab-ddl".into(),
                dry_run: false,
                write_capability: Some(token_clone),
                confirmed_table_name: None,
            },
        )
    });

    // Give execute_ddl_with_stores time to pass the pre-lock check and block on BEGIN IMMEDIATE
    std::thread::sleep(Duration::from_millis(80));
    ext_conn.execute_batch("COMMIT;").unwrap();

    let exec_err = handle.join().unwrap().unwrap_err();
    assert_eq!(
        exec_err.code,
        ErrorCode::Conflict,
        "in-transaction fingerprint verification MUST detect concurrent schema drift!"
    );

    // Verify `local_col` was NOT applied and ONLY `external_col` exists
    let check_conn = rusqlite::Connection::open(&data_db).unwrap();
    let mut stmt = check_conn
        .prepare("PRAGMA table_info(\"accounts\")")
        .unwrap();
    let cols: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(cols, vec!["id", "amount_text", "external_col"]);

    // Verify 0 pending audit records remain
    let meta_conn = rusqlite::Connection::open(&meta_db).unwrap();
    let pending_cnt: i64 = meta_conn
        .query_row(
            "SELECT COUNT(*) FROM audit_records WHERE status = 'pending'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(pending_cnt, 0);
}

#[tokio::test]
async fn r3_p1_sqlite_int_pk_non_nullable_env_staging_unlock_audit_and_async_export_cancel() {
    use rivet_db_lib::commands::connection::unlock_prod_with_audit;
    use rivet_db_lib::commands::transfer::{execute_csv_import_with_policy, TransferTaskRegistry};
    use rivet_db_lib::drivers::RivetDriver;
    use rivet_db_lib::security::capability::{CapabilityScopeDto, UnlockProdRequest};
    use rivet_db_lib::security::keyring::InMemoryCredentialStore;

    let dir = tempdir().unwrap();
    let data_db = dir.path().join("r3_p1.db");
    let meta_db = dir.path().join("r3_p1_meta.db");
    let export_dir = dir.path().join("exports");
    std::fs::create_dir_all(export_dir.join("staged-imports")).unwrap();

    {
        let conn = rusqlite::Connection::open(&data_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE int_pk_demo (id INTEGER PRIMARY KEY, label TEXT);
             CREATE TABLE big_export (id INTEGER PRIMARY KEY, payload TEXT);
             BEGIN IMMEDIATE;",
        )
        .unwrap();
        {
            let mut stmt = conn
                .prepare("INSERT INTO big_export (id, payload) VALUES (?, ?)")
                .unwrap();
            for i in 1..=60_000_i64 {
                stmt.execute(rusqlite::params![i, format!("row-payload-{i:06}-abcdef")])
                    .unwrap();
            }
        }
        conn.execute_batch("COMMIT;").unwrap();
    }

    // 1. SQLite `INTEGER PRIMARY KEY` MUST report `is_primary_key = true` AND `nullable = false`
    let sqlite_driver = SqliteDriver::new();
    sqlite_driver.register_local_path("sq-r3", data_db.clone());
    let snap = sqlite_driver
        .schema_snapshot(ConnectionLease {
            conn_id: "sq-r3".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap();
    let tbl = snap
        .tables
        .iter()
        .find(|t| t.name == "int_pk_demo")
        .expect("int_pk_demo present");
    let id_col = tbl.columns.iter().find(|c| c.name == "id").unwrap();
    assert!(id_col.is_primary_key);
    assert!(
        !id_col.nullable,
        "SQLite INTEGER PRIMARY KEY must have nullable=false"
    );

    // 2. Environment::Staging MUST round-trip faithfully through ConnectionRegistry
    let meta = MetaStore::open(&meta_db).unwrap();
    let saved_prod = meta
        .insert_connection(NewConnectionRecord {
            name: "Staging & Prod Audit".into(),
            engine: EngineKind::Sqlite,
            environment: Environment::Staging,
            group_name: None,
            default_schema: None,
            favorite: false,
            sort_order: 0,
            host: None,
            port: None,
            database_name: data_db.to_string_lossy().into_owned(),
            username: None,
            credential_ref: None,
            tls_config_json: "{}".into(),
            ssh_config_json: "{}".into(),
            proxy_config_json: "{}".into(),
            readonly_default: false,
        })
        .unwrap();

    let registry = ConnectionRegistry::new();
    let staging_drv = SqliteDriver::new();
    staging_drv.register_local_path(&saved_prod.id, data_db.clone());
    registry
        .register_with_environment(
            DriverConnectionConfig {
                conn_id: saved_prod.id.clone(),
                engine: EngineKind::Sqlite,
                host: None,
                port: None,
                database: data_db.to_string_lossy().into_owned(),
                username: None,
                credential_ref: None,
                ephemeral_uri: None,
                read_only: false,
                ..Default::default()
            },
            Environment::Staging,
            Arc::new(EngineDriver::Sqlite(staging_drv)),
        )
        .unwrap();
    let listed = registry.list_connections();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].environment, Environment::Staging);

    // 3. `unlock_prod_with_audit` MUST persist an AEAD-sealed `action = 'unlock'` committed record!
    let creds = InMemoryCredentialStore::new();
    let cap_store = InMemoryCapabilityStore::new();
    let audit_store = SqliteAuditStore::open(&meta_db, 30).unwrap();
    let unlocked = unlock_prod_with_audit(
        "main",
        &registry,
        &creds,
        &cap_store,
        &audit_store,
        UnlockProdRequest {
            conn_id: saved_prod.id.clone(),
            generation: 1,
            owner_id: "tab-r3".into(),
            reason: "verify unlock audit persistence".into(),
            ticket: "CHG-2026-UNLOCK".into(),
            reauth_token: "ok-reauth".into(),
            ttl_seconds: Some(300),
            scopes: Some(CapabilityScopeDto {
                grid_write: true,
                sql_write: true,
                ddl: true,
                import: true,
                export_unmasked: false,
            }),
        },
    )
    .expect("unlock_prod_with_audit should succeed");

    {
        let meta_conn = rusqlite::Connection::open(&meta_db).unwrap();
        let (action, status): (String, String) = meta_conn
            .query_row(
                "SELECT action, status FROM audit_records WHERE id = ?1",
                rusqlite::params![unlocked.audit_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(action, "unlock");
        assert_eq!(status, "committed");
    }

    // 4. DEV/STAGING writable import (`require_capability = false`) succeeds without capability token!
    let imp_backend = SqliteImportBackend::new(&data_db);
    let dev_csv = b"id,label\n10,dev-row\n";
    let dev_imp = execute_csv_import_with_policy(
        "main",
        false,
        EngineKind::Sqlite,
        &["id".into(), "label".into()],
        &cap_store,
        &imp_backend,
        &dev_csv[..],
        &ImportRequest {
            task_id: None,
            conn_id: saved_prod.id.clone(),
            generation: 1,
            owner_id: "tab-r3".into(),
            table: QualifiedName {
                schema: None,
                name: "int_pk_demo".into(),
            },
            format: ImportFormat::Csv,
            source_handle: "scoped://dev.csv".into(),
            conflict: ConflictMode::Ignore,
            primary_key_columns: vec!["id".into()],
            options: CsvImportOptions::default(),
            write_capability: String::new(),
        },
        &AtomicBool::new(false),
    )
    .expect("writable DEV/STAGING import without capability token should succeed");
    assert_eq!(dev_imp.imported, 1);

    // 5. Async `spawn_blocking` export cancellation aborts a 60,000-row export mid-stream!
    let transfers = Arc::new(TransferTaskRegistry::new());
    let task_id = "export-cancel-60k".to_string();
    let cancel_flag = transfers.register(task_id.clone());

    let db_path_bg = data_db.clone();
    let exp_dir_bg = export_dir.clone();
    let flag_bg = Arc::clone(&cancel_flag);
    let export_handle = tokio::task::spawn_blocking(move || {
        let local_caps = InMemoryCapabilityStore::new();
        let local_masking = DefaultMaskingPolicy::new();
        stream_sqlite_export_to_atomic_file(
            "main",
            &db_path_bg,
            &exp_dir_bg,
            &local_caps,
            &local_masking,
            &ExportRequest {
                task_id: None,
                conn_id: "sq-r3".into(),
                generation: 1,
                owner_id: "tab-r3".into(),
                table: QualifiedName {
                    schema: None,
                    name: "big_export".into(),
                },
                sql: None,
                destination_handle: "big_60k.csv".into(),
                format: ExportFormat::Csv,
                mask_mode: ExportMaskMode::Masked,
                write_capability: None,
                include_utf8_bom: false,
                csv_null_token: "\\N".into(),
            },
            flag_bg.as_ref(),
        )
    });

    // Yield briefly then flip cancel flag via TransferTaskRegistry concurrently!
    tokio::time::sleep(Duration::from_millis(5)).await;
    assert!(transfers.cancel(&task_id));

    let exp_res = export_handle.await.unwrap().unwrap();
    assert!(
        exp_res.cancelled,
        "concurrent transfer_cancel MUST abort async spawn_blocking export"
    );
    assert!(
        exp_res.rows_written < 60_000,
        "cancelled export must stop early, got {}",
        exp_res.rows_written
    );
    assert!(
        !export_dir.join("big_60k.csv").exists(),
        "cancelled export MUST NOT commit destination file"
    );
}

#[tokio::test]
async fn r4_p1_scoped_handle_purpose_single_use_import_audit_and_sqlite_text_pk_nullable() {
    use rivet_db_lib::commands::transfer::execute_csv_import_with_audit;
    use rivet_db_lib::drivers::RivetDriver;
    use rivet_db_lib::storage::paths::ScopedFilePurpose;

    let dir = tempdir().unwrap();
    let data_db = dir.path().join("r4_wiring.db");
    let meta_db = dir.path().join("r4_meta.db");
    let export_dir = dir.path().join("exports");
    std::fs::create_dir_all(export_dir.join("staged-imports")).unwrap();

    {
        let conn = rusqlite::Connection::open(&data_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE pk_int (id INTEGER PRIMARY KEY, label TEXT);
             CREATE TABLE pk_text_nullable (k TEXT PRIMARY KEY, val TEXT);
             CREATE TABLE pk_text_nn (k TEXT PRIMARY KEY NOT NULL, val TEXT);",
        )
        .unwrap();
    }

    // 1. P2-1: SQLite `INTEGER PRIMARY KEY` is non-null, while plain `TEXT PRIMARY KEY` (no NOT NULL) IS nullable!
    let drv = SqliteDriver::new();
    drv.register_local_path("sq-r4", data_db.clone());
    let snap = drv
        .schema_snapshot(ConnectionLease {
            conn_id: "sq-r4".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap();
    let int_col = snap
        .tables
        .iter()
        .find(|t| t.name == "pk_int")
        .unwrap()
        .columns
        .iter()
        .find(|c| c.name == "id")
        .unwrap();
    assert!(int_col.is_primary_key && !int_col.nullable);

    let text_null_col = snap
        .tables
        .iter()
        .find(|t| t.name == "pk_text_nullable")
        .unwrap()
        .columns
        .iter()
        .find(|c| c.name == "k")
        .unwrap();
    assert!(
        text_null_col.is_primary_key && text_null_col.nullable,
        "SQLite plain TEXT PRIMARY KEY without NOT NULL allows NULLs"
    );

    let text_nn_col = snap
        .tables
        .iter()
        .find(|t| t.name == "pk_text_nn")
        .unwrap()
        .columns
        .iter()
        .find(|c| c.name == "k")
        .unwrap();
    assert!(text_nn_col.is_primary_key && !text_nn_col.nullable);

    // 2. R4-03 / P1-2: Backend ScopedFileRegistry strictly isolates ImportSource vs ExportDestination
    // AND consumes ExportDestination handles atomically on single use!
    let scoped = ScopedFileRegistry::new();
    let imp_handle = scoped
        .register_for_purpose_under(
            &export_dir,
            Path::new("staged-imports/a.csv"),
            ScopedFilePurpose::ImportSource,
        )
        .unwrap();
    let exp_handle = scoped
        .register_for_purpose_under(
            &export_dir,
            Path::new("t_1.csv"),
            ScopedFilePurpose::ExportDestination,
        )
        .unwrap();

    // Import handle CANNOT be used as ExportDestination (blocks overwriting staged CSV!)
    assert_eq!(
        scoped
            .take_handle_for(&imp_handle, ScopedFilePurpose::ExportDestination)
            .unwrap_err()
            .code,
        ErrorCode::ExportPathDenied
    );
    // Export handle CANNOT be used as ImportSource
    assert_eq!(
        scoped
            .resolve_handle_for(&exp_handle, ScopedFilePurpose::ImportSource)
            .unwrap_err()
            .code,
        ErrorCode::ExportPathDenied
    );
    // Export handle succeeds ONCE, then second use is REJECTED (prevents cross-table overwrite!)
    assert!(scoped
        .take_handle_for(&exp_handle, ScopedFilePurpose::ExportDestination)
        .is_ok());
    assert_eq!(
        scoped
            .take_handle_for(&exp_handle, ScopedFilePurpose::ExportDestination)
            .unwrap_err()
            .code,
        ErrorCode::ExportPathDenied
    );

    // 3. P1-1: CSV import writes AEAD-sealed `action = 'import'` audit record (`committed` on success, `failed` on cancel)
    let meta = MetaStore::open(&meta_db).unwrap();
    let saved = meta
        .insert_connection(NewConnectionRecord {
            name: "R4 Import Audit".into(),
            engine: EngineKind::Sqlite,
            environment: Environment::Dev,
            group_name: None,
            default_schema: None,
            favorite: false,
            sort_order: 0,
            host: None,
            port: None,
            database_name: data_db.to_string_lossy().into_owned(),
            username: None,
            credential_ref: None,
            tls_config_json: "{}".into(),
            ssh_config_json: "{}".into(),
            proxy_config_json: "{}".into(),
            readonly_default: false,
        })
        .unwrap();
    let cap_store = InMemoryCapabilityStore::new();
    let audit_store = SqliteAuditStore::open(&meta_db, 30).unwrap();
    let backend = SqliteImportBackend::new(&data_db);

    let csv_ok = b"id,label\n1,alpha\n2,beta\n";
    let imp_ok = execute_csv_import_with_audit(
        "main",
        false,
        EngineKind::Sqlite,
        &["id".into(), "label".into()],
        &cap_store,
        &audit_store,
        &backend,
        &csv_ok[..],
        &ImportRequest {
            task_id: None,
            conn_id: saved.id.clone(),
            generation: 1,
            owner_id: "tab-r4".into(),
            table: QualifiedName {
                schema: None,
                name: "pk_int".into(),
            },
            format: ImportFormat::Csv,
            source_handle: imp_handle.clone(),
            conflict: ConflictMode::Upsert,
            primary_key_columns: vec!["id".into()],
            options: CsvImportOptions::default(),
            write_capability: String::new(),
        },
        &AtomicBool::new(false),
    )
    .expect("DEV audited CSV import should succeed");
    assert_eq!(imp_ok.imported, 2);

    // Cancelled import MUST finalize audit as `failed` (0 pending)
    let csv_cancel = b"id,label\n3,gamma\n";
    let imp_cancel = execute_csv_import_with_audit(
        "main",
        false,
        EngineKind::Sqlite,
        &["id".into(), "label".into()],
        &cap_store,
        &audit_store,
        &backend,
        &csv_cancel[..],
        &ImportRequest {
            task_id: None,
            conn_id: saved.id.clone(),
            generation: 1,
            owner_id: "tab-r4".into(),
            table: QualifiedName {
                schema: None,
                name: "pk_int".into(),
            },
            format: ImportFormat::Csv,
            source_handle: imp_handle.clone(),
            conflict: ConflictMode::Upsert,
            primary_key_columns: vec!["id".into()],
            options: CsvImportOptions::default(),
            write_capability: String::new(),
        },
        &AtomicBool::new(true),
    )
    .expect("cancelled import returns structured cancelled result");
    assert!(imp_cancel.cancelled);

    // Unauthorized PROD import MUST still return FORBIDDEN
    let prod_err = execute_csv_import_with_audit(
        "main",
        true,
        EngineKind::Sqlite,
        &["id".into(), "label".into()],
        &cap_store,
        &audit_store,
        &backend,
        &csv_cancel[..],
        &ImportRequest {
            task_id: None,
            conn_id: saved.id,
            generation: 1,
            owner_id: "tab-r4".into(),
            table: QualifiedName {
                schema: None,
                name: "pk_int".into(),
            },
            format: ImportFormat::Csv,
            source_handle: imp_handle,
            conflict: ConflictMode::Upsert,
            primary_key_columns: vec!["id".into()],
            options: CsvImportOptions::default(),
            write_capability: String::new(),
        },
        &AtomicBool::new(false),
    )
    .unwrap_err();
    assert_eq!(prod_err.code, ErrorCode::Forbidden);

    let meta_conn = rusqlite::Connection::open(&meta_db).unwrap();
    let committed_imports: i64 = meta_conn
        .query_row(
            "SELECT COUNT(*) FROM audit_records WHERE action = 'import' AND status = 'committed'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let failed_imports: i64 = meta_conn
        .query_row(
            "SELECT COUNT(*) FROM audit_records WHERE action = 'import' AND status = 'failed'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let pending_imports: i64 = meta_conn
        .query_row(
            "SELECT COUNT(*) FROM audit_records WHERE status = 'pending'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(committed_imports, 1);
    assert_eq!(failed_imports, 1);
    assert_eq!(pending_imports, 0);
}

#[tokio::test]
async fn t4_01_sqlite_foreign_keys_saved_queries_and_schema_hash_keyed_er_layouts() {
    use rivet_db_lib::drivers::{ForeignKeyMeta, RivetDriver};

    let dir = tempdir().unwrap();
    let data_db = dir.path().join("t4_er.db");
    let meta_db = dir.path().join("t4_meta.db");

    {
        let conn = rusqlite::Connection::open(&data_db).unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
             CREATE TABLE orders (
                 id INTEGER PRIMARY KEY,
                 user_id INTEGER NOT NULL REFERENCES users(id)
             );",
        )
        .unwrap();
    }

    let drv = SqliteDriver::new();
    drv.register_local_path("sq-er", data_db.clone());
    let snap1 = drv
        .schema_snapshot(ConnectionLease {
            conn_id: "sq-er".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap();

    let orders_tbl = snap1
        .tables
        .iter()
        .find(|t| t.name == "orders")
        .expect("orders table present");
    assert_eq!(
        orders_tbl.foreign_keys,
        vec![ForeignKeyMeta {
            from_column: "user_id".into(),
            to_table: "users".into(),
            to_column: "id".into(),
            constraint_id: Some(0),
            seq: 0,
            on_update: None,
            on_delete: None,
        }]
    );

    let meta = MetaStore::open(&meta_db).unwrap();
    let saved_conn = meta
        .insert_connection(NewConnectionRecord {
            name: "ER Test DB".into(),
            engine: EngineKind::Sqlite,
            environment: Environment::Dev,
            group_name: None,
            default_schema: None,
            favorite: false,
            sort_order: 0,
            host: None,
            port: None,
            database_name: data_db.to_string_lossy().into_owned(),
            username: None,
            credential_ref: None,
            tls_config_json: "{}".into(),
            ssh_config_json: "{}".into(),
            proxy_config_json: "{}".into(),
            readonly_default: false,
        })
        .unwrap();

    // Save ER layout keyed by snap1.schema_hash
    let layout_v1 = r#"{"users":{"x":40,"y":40},"orders":{"x":340,"y":40}}"#;
    meta.save_er_layout(&saved_conn.id, &snap1.schema_hash, layout_v1)
        .unwrap();
    assert_eq!(
        meta.get_er_layout(&saved_conn.id, &snap1.schema_hash)
            .unwrap()
            .as_deref(),
        Some(layout_v1)
    );

    // Mutate schema -> schema_hash changes -> stale ER layout MUST NOT be silently returned!
    {
        let conn = rusqlite::Connection::open(&data_db).unwrap();
        conn.execute_batch("CREATE TABLE invoices (id INTEGER PRIMARY KEY, order_id INTEGER REFERENCES orders(id));")
            .unwrap();
    }
    let snap2 = drv
        .schema_snapshot(ConnectionLease {
            conn_id: "sq-er".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap();
    assert_ne!(snap1.schema_hash, snap2.schema_hash);
    assert_eq!(
        meta.get_er_layout(&saved_conn.id, &snap2.schema_hash)
            .unwrap(),
        None,
        "ER layout lookup MUST miss when schema_hash changes"
    );

    // Saved queries CRUD round-trip
    let q = meta
        .insert_saved_query(
            Some(&saved_conn.id),
            "Top Orders",
            "SELECT * FROM orders LIMIT 50;",
            None,
            false,
        )
        .unwrap();
    let listed = meta.list_saved_queries(Some(&saved_conn.id)).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, q.id);
    meta.delete_saved_query(&q.id).unwrap();
    assert!(meta
        .list_saved_queries(Some(&saved_conn.id))
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn r5_regressions_fk_diff_saved_query_update_schema_hash_implicit_fk_desc_pk_and_redis_unlock(
) {
    use rivet_db_lib::commands::connection::unlock_prod_with_audit_and_redis;
    use rivet_db_lib::commands::redis::{
        connect_redis_with_stores, exec_redis_with_stores, RedisConnectRequest, RedisExecRequest,
    };
    use rivet_db_lib::drivers::redis::RedisWorkbenchRegistry;
    use rivet_db_lib::drivers::{ForeignKeyMeta, RivetDriver};
    use rivet_db_lib::schema::diff::diff_schema_snapshots;
    use rivet_db_lib::security::capability::{CapabilityScopeDto, UnlockProdRequest};
    use rivet_db_lib::security::keyring::InMemoryCredentialStore;

    let tmp = tempdir().unwrap();
    let src_db = tmp.path().join("r5_src.db");
    let dst_db = tmp.path().join("r5_dst.db");
    let meta_db = tmp.path().join("r5_meta.db");

    // 1. R5-05 (implicit FK target), R5-08 (INTEGER PRIMARY KEY DESC nullable), R5-02 (FK diff convergence)
    {
        let conn = rusqlite::Connection::open(&src_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE Fparent (code TEXT PRIMARY KEY, label TEXT);
             CREATE TABLE Himplicit (id INTEGER PRIMARY KEY, ref TEXT REFERENCES Fparent);
             CREATE TABLE Kdesc (id INTEGER PRIMARY KEY DESC, name TEXT);
             INSERT INTO Kdesc VALUES (NULL, 'desc-null');
             CREATE TABLE Wrowid (id INTEGER PRIMARY KEY, name TEXT) WITHOUT ROWID;
             CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT);
             CREATE TABLE child (id INTEGER PRIMARY KEY, t_id INTEGER REFERENCES t(id));",
        )
        .unwrap();
    }
    {
        let conn = rusqlite::Connection::open(&dst_db).unwrap();
        conn.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT);")
            .unwrap();
    }

    let drv = SqliteDriver::new();
    drv.register_local_path("r5-src", src_db.clone());
    drv.register_local_path("r5-dst", dst_db.clone());

    let src_snap = drv
        .schema_snapshot(ConnectionLease {
            conn_id: "r5-src".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap();

    // R5-05: Implicit FK `REFERENCES Fparent` resolves to `Fparent.code`, NOT `Fparent.id`!
    let himp = src_snap
        .tables
        .iter()
        .find(|t| t.name == "Himplicit")
        .unwrap();
    assert_eq!(
        himp.foreign_keys,
        vec![ForeignKeyMeta {
            from_column: "ref".into(),
            to_table: "Fparent".into(),
            to_column: "code".into(),
            constraint_id: Some(0),
            seq: 0,
            on_update: None,
            on_delete: None,
        }]
    );

    // R5-08: `INTEGER PRIMARY KEY DESC` is nullable=true, regular `INTEGER PRIMARY KEY` & `WITHOUT ROWID` are nullable=false
    let kdesc = src_snap.tables.iter().find(|t| t.name == "Kdesc").unwrap();
    let kdesc_id = kdesc.columns.iter().find(|c| c.name == "id").unwrap();
    assert!(kdesc_id.is_primary_key);
    assert!(
        kdesc_id.nullable,
        "INTEGER PRIMARY KEY DESC in SQLite allows NULL and MUST report nullable=true"
    );

    let wrowid = src_snap.tables.iter().find(|t| t.name == "Wrowid").unwrap();
    let wrowid_id = wrowid.columns.iter().find(|c| c.name == "id").unwrap();
    assert!(
        !wrowid_id.nullable,
        "WITHOUT ROWID PK MUST report nullable=false"
    );

    let t_tbl = src_snap.tables.iter().find(|t| t.name == "t").unwrap();
    assert!(
        !t_tbl.columns[0].nullable,
        "standard INTEGER PRIMARY KEY MUST report nullable=false"
    );

    // R5-02: Schema Diff for new table `child` emits FOREIGN KEY constraint and converges to 0 diffs!
    let src_pair_db = tmp.path().join("r5_pair_src.db");
    {
        let conn = rusqlite::Connection::open(&src_pair_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT);
             CREATE TABLE child (id INTEGER PRIMARY KEY, t_id INTEGER REFERENCES t(id));",
        )
        .unwrap();
    }
    drv.register_local_path("r5-pair-src", src_pair_db.clone());
    let pair_src_snap = drv
        .schema_snapshot(ConnectionLease {
            conn_id: "r5-pair-src".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap();
    let dst_snap = drv
        .schema_snapshot(ConnectionLease {
            conn_id: "r5-dst".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap();

    let diff_report = diff_schema_snapshots(
        EngineKind::Sqlite,
        EngineKind::Sqlite,
        &pair_src_snap,
        &dst_snap,
    )
    .unwrap();
    assert!(diff_report.executable);
    assert!(diff_report.statements.iter().any(|s| s
        .sql
        .contains("FOREIGN KEY (\"t_id\") REFERENCES \"t\" (\"id\")")));

    // Execute generated SQL in target DB and confirm FK exists AND re-diff converges to 0 changes!
    {
        let conn = rusqlite::Connection::open(&dst_db).unwrap();
        for stmt in &diff_report.statements {
            if !stmt.commented_out {
                conn.execute_batch(&stmt.sql).unwrap();
            }
        }
    }
    let dst_after = drv
        .schema_snapshot(ConnectionLease {
            conn_id: "r5-dst".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap();
    let child_after = dst_after.tables.iter().find(|t| t.name == "child").unwrap();
    assert_eq!(child_after.foreign_keys.len(), 1);
    let rediff = diff_schema_snapshots(
        EngineKind::Sqlite,
        EngineKind::Sqlite,
        &pair_src_snap,
        &dst_after,
    )
    .unwrap();
    assert_eq!(rediff.summary.added_tables, 0);
    assert_eq!(rediff.summary.modified_tables, 0);

    // 2. R5-04: Rebuilding `x(k TEXT, v TEXT)` -> `x(k TEXT NOT NULL PRIMARY KEY, v TEXT)` MUST change schema_hash!
    let hash_db = tmp.path().join("r5_hash.db");
    {
        let conn = rusqlite::Connection::open(&hash_db).unwrap();
        conn.execute_batch("CREATE TABLE x (k TEXT, v TEXT);")
            .unwrap();
    }
    drv.register_local_path("r5-hash", hash_db.clone());
    let h1 = drv
        .schema_snapshot(ConnectionLease {
            conn_id: "r5-hash".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap()
        .schema_hash;
    {
        let conn = rusqlite::Connection::open(&hash_db).unwrap();
        conn.execute_batch("DROP TABLE x; CREATE TABLE x (k TEXT NOT NULL PRIMARY KEY, v TEXT);")
            .unwrap();
    }
    let h2 = drv
        .schema_snapshot(ConnectionLease {
            conn_id: "r5-hash".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap()
        .schema_hash;
    assert_ne!(
        h1, h2,
        "PK/NOT NULL constraint change MUST produce a distinct schema_hash"
    );

    // 3. R5-03: Updating a saved query by existing ID updates in-place instead of creating a duplicate!
    let meta = MetaStore::open(&meta_db).unwrap();
    let c = meta
        .insert_connection(NewConnectionRecord {
            name: "R5 Meta Conn".into(),
            engine: EngineKind::Sqlite,
            environment: Environment::Dev,
            group_name: None,
            default_schema: None,
            favorite: false,
            sort_order: 0,
            host: None,
            port: None,
            database_name: src_db.to_string_lossy().into_owned(),
            username: None,
            credential_ref: None,
            tls_config_json: "{}".into(),
            ssh_config_json: "{}".into(),
            proxy_config_json: "{}".into(),
            readonly_default: false,
        })
        .unwrap();
    let q1 = meta
        .insert_saved_query(Some(&c.id), "r5-saved", "SELECT 1;", None, false)
        .unwrap();
    let q1_updated = meta
        .update_saved_query(
            &q1.id,
            Some(&c.id),
            "r5-saved",
            "SELECT 2;",
            None,
            Some(true),
        )
        .unwrap();
    assert_eq!(q1_updated.id, q1.id);
    assert_eq!(q1_updated.sql_text, "SELECT 2;");
    let all_q = meta.list_saved_queries(Some(&c.id)).unwrap();
    assert_eq!(
        all_q.len(),
        1,
        "updating by ID must NOT insert a duplicate row"
    );

    // 4. R5-06: Redis PROD unlock end-to-end through `unlock_prod_with_audit_and_redis` -> `exec_redis_with_stores`
    let registry = ConnectionRegistry::new();
    let redis_reg = RedisWorkbenchRegistry::new();
    let creds = InMemoryCredentialStore::new();
    let caps = InMemoryCapabilityStore::new();
    let audit = SqliteAuditStore::open(&meta_db, 30).unwrap();

    let prod_redis = connect_redis_with_stores(
        &redis_reg,
        &creds,
        RedisConnectRequest {
            name: "Prod Redis".into(),
            host: "127.0.0.1".into(),
            port: 6379,
            db: 0,
            environment: Environment::Prod,
            password: None,
            read_only: false,
            sandbox: true,
        },
    )
    .await
    .unwrap();
    assert!(prod_redis.read_only);

    // Without capability -> FORBIDDEN
    let blocked = exec_redis_with_stores(
        "main",
        &redis_reg,
        &creds,
        &caps,
        RedisExecRequest {
            session_id: prod_redis.session_id.clone(),
            owner_id: "tab-redis-r5".into(),
            command_line: "SET r5:key ok".into(),
            write_capability: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(blocked.code, ErrorCode::Forbidden);

    // Unlock via standard PROD unlock path (supports Redis registry + persists AEAD audit!)
    let unlock_resp = unlock_prod_with_audit_and_redis(
        "main",
        &registry,
        Some(&redis_reg),
        &creds,
        &caps,
        &audit,
        UnlockProdRequest {
            conn_id: prod_redis.session_id.clone(),
            generation: prod_redis.generation,
            owner_id: "tab-redis-r5".into(),
            reason: "R5 Redis PROD unlock check".into(),
            ticket: "CHG-R5-REDIS".into(),
            reauth_token: "reauth-ok".into(),
            ttl_seconds: Some(300),
            scopes: Some(CapabilityScopeDto {
                grid_write: false,
                sql_write: true,
                ddl: false,
                import: false,
                export_unmasked: false,
            }),
        },
    )
    .expect("Redis PROD session must unlock via conn_unlock_prod flow");

    assert_eq!(
        audit
            .record_status(&unlock_resp.audit_id)
            .unwrap()
            .as_deref(),
        Some("committed")
    );

    // Write succeeds with issued capability!
    let ok_write = exec_redis_with_stores(
        "main",
        &redis_reg,
        &creds,
        &caps,
        RedisExecRequest {
            session_id: prod_redis.session_id.clone(),
            owner_id: "tab-redis-r5".into(),
            command_line: "SET r5:key ok".into(),
            write_capability: Some(unlock_resp.token),
        },
    )
    .await
    .expect("SET with valid PROD capability must succeed");
    assert_eq!(ok_write.output, "OK");
}

#[tokio::test]
async fn r6_regressions_composite_fk_cascade_actions_table_list_wr_and_saved_query_partial_update()
{
    use rivet_db_lib::commands::workspace::SaveQueryRequest;
    use rivet_db_lib::drivers::RivetDriver;
    use rivet_db_lib::schema::diff::diff_schema_snapshots;

    let tmp = tempdir().unwrap();
    let src_db = tmp.path().join("r6_src.db");
    let dst_db = tmp.path().join("r6_dst.db");
    let action_src_db = tmp.path().join("r6_act_src.db");
    let action_dst_db = tmp.path().join("r6_act_dst.db");
    let meta_db = tmp.path().join("r6_meta.db");

    // 1. R6-01 (Composite FK grouped cleanly) + R6-02 (ON DELETE CASCADE / ON UPDATE RESTRICT)
    //    + R6-06 (Default string containing 'WITHOUT ROWID' MUST NOT be treated as WITHOUT ROWID!)
    {
        let conn = rusqlite::Connection::open(&src_db).unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE t (a TEXT NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (a, b));
             CREATE TABLE child (
               id INTEGER PRIMARY KEY,
               x TEXT,
               y INTEGER,
               FOREIGN KEY (x, y) REFERENCES t (a, b) ON DELETE CASCADE ON UPDATE RESTRICT
             );
             CREATE TABLE Ktext (id TEXT PRIMARY KEY, note TEXT DEFAULT 'WITHOUT ROWID');
             INSERT INTO Ktext VALUES (NULL, 'ok');
             CREATE TABLE Wreal (id TEXT PRIMARY KEY, note TEXT) WITHOUT ROWID;",
        )
        .unwrap();
    }
    {
        let conn = rusqlite::Connection::open(&dst_db).unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE t (a TEXT NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (a, b));
             CREATE TABLE Ktext (id TEXT PRIMARY KEY, note TEXT DEFAULT 'WITHOUT ROWID');
             CREATE TABLE Wreal (id TEXT PRIMARY KEY, note TEXT) WITHOUT ROWID;",
        )
        .unwrap();
    }

    let drv = SqliteDriver::new();
    drv.register_local_path("r6-src", src_db.clone());
    drv.register_local_path("r6-dst", dst_db.clone());

    let src_snap = drv
        .schema_snapshot(ConnectionLease {
            conn_id: "r6-src".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap();
    let dst_snap = drv
        .schema_snapshot(ConnectionLease {
            conn_id: "r6-dst".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap();

    // R6-06: Ktext has `DEFAULT 'WITHOUT ROWID'` (wr=0) -> nullable MUST be true; Wreal (wr=1) -> nullable MUST be false!
    let ktext = src_snap.tables.iter().find(|t| t.name == "Ktext").unwrap();
    assert!(
        ktext.columns[0].nullable,
        "Ktext with DEFAULT 'WITHOUT ROWID' has wr=0 and MUST report nullable=true"
    );
    let wreal = src_snap.tables.iter().find(|t| t.name == "Wreal").unwrap();
    assert!(
        !wreal.columns[0].nullable,
        "Genuine WITHOUT ROWID table has wr=1 and MUST report nullable=false"
    );

    // R6-01 & R6-02: Schema Diff emits ONE grouped composite FK with ON DELETE CASCADE ON UPDATE RESTRICT
    let report =
        diff_schema_snapshots(EngineKind::Sqlite, EngineKind::Sqlite, &src_snap, &dst_snap)
            .unwrap();
    assert!(report.executable);
    assert!(report.warnings.is_empty());
    let create_sql = report
        .statements
        .iter()
        .find(|s| s.sql.contains("CREATE TABLE \"child\""))
        .expect("must emit CREATE TABLE child")
        .sql
        .clone();
    assert!(
        create_sql.contains(
            "FOREIGN KEY (\"x\", \"y\") REFERENCES \"t\" (\"a\", \"b\") ON DELETE CASCADE ON UPDATE RESTRICT"
        ),
        "expected grouped composite FK with cascade/restrict actions, got:\n{create_sql}"
    );

    // Execute generated SQL in target DB and verify real DML under PRAGMA foreign_keys = ON!
    {
        let conn = rusqlite::Connection::open(&dst_db).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        conn.execute_batch(&create_sql).unwrap();

        // Valid composite FK insert succeeds (previously failed with `foreign key mismatch`!)
        conn.execute("INSERT INTO t (a, b) VALUES ('blue', 2)", [])
            .unwrap();
        conn.execute("INSERT INTO child (id, x, y) VALUES (5, 'blue', 2)", [])
            .unwrap();

        // Invalid composite FK insert MUST fail
        let bad_insert = conn.execute("INSERT INTO child (id, x, y) VALUES (6, 'blue', 99)", []);
        assert!(
            bad_insert.is_err(),
            "invalid composite FK row must be rejected"
        );

        // ON DELETE CASCADE MUST delete child row cleanly when parent row is deleted!
        conn.execute("DELETE FROM t WHERE a = 'blue' AND b = 2", [])
            .unwrap();
        let remaining_children: i64 = conn
            .query_row("SELECT COUNT(*) FROM child", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            remaining_children, 0,
            "ON DELETE CASCADE must remove child rows when parent is deleted"
        );
    }

    // Re-diff converges to 0 changes AND exact same schema_hash!
    let dst_after = drv
        .schema_snapshot(ConnectionLease {
            conn_id: "r6-dst".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap();
    assert_eq!(src_snap.schema_hash, dst_after.schema_hash);
    let rediff = diff_schema_snapshots(
        EngineKind::Sqlite,
        EngineKind::Sqlite,
        &src_snap,
        &dst_after,
    )
    .unwrap();
    assert_eq!(rediff.summary.added_tables, 0);
    assert_eq!(rediff.summary.modified_tables, 0);

    // 2. R6-02 existing table action-only change MUST change schema_hash, mark modified_tables=1,
    //    executable=false, and emit SQLITE_FK_REBUILD_REQUIRED!
    {
        let c1 = rusqlite::Connection::open(&action_src_db).unwrap();
        c1.execute_batch(
            "CREATE TABLE p (id INTEGER PRIMARY KEY);
             CREATE TABLE c (id INTEGER PRIMARY KEY, p_id INTEGER REFERENCES p(id) ON DELETE CASCADE);",
        )
        .unwrap();
        let c2 = rusqlite::Connection::open(&action_dst_db).unwrap();
        c2.execute_batch(
            "CREATE TABLE p (id INTEGER PRIMARY KEY);
             CREATE TABLE c (id INTEGER PRIMARY KEY, p_id INTEGER REFERENCES p(id));",
        )
        .unwrap();
    }
    drv.register_local_path("r6-act-src", action_src_db.clone());
    drv.register_local_path("r6-act-dst", action_dst_db.clone());
    let asrc = drv
        .schema_snapshot(ConnectionLease {
            conn_id: "r6-act-src".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap();
    let adst = drv
        .schema_snapshot(ConnectionLease {
            conn_id: "r6-act-dst".into(),
            generation: ConnectionGeneration(1),
        })
        .await
        .unwrap();
    assert_ne!(
        asrc.schema_hash, adst.schema_hash,
        "ON DELETE CASCADE vs NO ACTION MUST produce distinct schema_hash"
    );
    let act_diff =
        diff_schema_snapshots(EngineKind::Sqlite, EngineKind::Sqlite, &asrc, &adst).unwrap();
    assert_eq!(act_diff.summary.modified_tables, 1);
    assert!(!act_diff.executable);
    assert!(act_diff
        .warnings
        .iter()
        .any(|w| w.code == "SQLITE_FK_REBUILD_REQUIRED"));

    // 3. R6-04: Saved query partial update preserves omitted `folder` & `pinned`, while allowing
    //    explicit clear (`folder: null`) / move (`folder: "Ops"`) / unpin (`pinned: false`)!
    let meta = MetaStore::open(&meta_db).unwrap();
    let conn_rec = meta
        .insert_connection(NewConnectionRecord {
            name: "R6 Saved Meta".into(),
            engine: EngineKind::Sqlite,
            environment: Environment::Dev,
            group_name: None,
            default_schema: None,
            favorite: false,
            sort_order: 0,
            host: None,
            port: None,
            database_name: src_db.to_string_lossy().into_owned(),
            username: None,
            credential_ref: None,
            tls_config_json: "{}".into(),
            ssh_config_json: "{}".into(),
            proxy_config_json: "{}".into(),
            readonly_default: false,
        })
        .unwrap();
    let created = meta
        .insert_saved_query(
            Some(&conn_rec.id),
            "pinned-edge",
            "SELECT 3;",
            Some("QA6"),
            true,
        )
        .unwrap();

    // Deserialize partial JSON omitting `folder` and `pinned` (just like UI overwrite!)
    let partial_req: SaveQueryRequest = serde_json::from_value(serde_json::json!({
        "id": created.id,
        "connId": conn_rec.id,
        "title": "pinned-edge",
        "sqlText": "SELECT 4;"
    }))
    .unwrap();
    assert!(partial_req.folder.is_none());
    assert!(partial_req.pinned.is_none());

    let updated_preserve = meta
        .update_saved_query(
            partial_req.id.as_deref().unwrap(),
            partial_req.conn_id.as_deref(),
            &partial_req.title,
            &partial_req.sql_text,
            partial_req.folder.as_ref().map(|o| o.as_deref()),
            partial_req.pinned,
        )
        .unwrap();
    assert_eq!(updated_preserve.id, created.id);
    assert_eq!(updated_preserve.sql_text, "SELECT 4;");
    assert_eq!(updated_preserve.folder.as_deref(), Some("QA6"));
    assert!(updated_preserve.pinned);

    // Explicit folder move & unpin
    let move_req: SaveQueryRequest = serde_json::from_value(serde_json::json!({
        "id": created.id,
        "connId": conn_rec.id,
        "title": "pinned-edge",
        "sqlText": "SELECT 5;",
        "folder": "Ops",
        "pinned": false
    }))
    .unwrap();
    let updated_moved = meta
        .update_saved_query(
            move_req.id.as_deref().unwrap(),
            move_req.conn_id.as_deref(),
            &move_req.title,
            &move_req.sql_text,
            move_req.folder.as_ref().map(|o| o.as_deref()),
            move_req.pinned,
        )
        .unwrap();
    assert_eq!(updated_moved.folder.as_deref(), Some("Ops"));
    assert!(!updated_moved.pinned);

    // Explicit folder clear (`folder: null`) while preserving pinned
    let clear_req: SaveQueryRequest = serde_json::from_value(serde_json::json!({
        "id": created.id,
        "connId": conn_rec.id,
        "title": "pinned-edge",
        "sqlText": "SELECT 6;",
        "folder": null
    }))
    .unwrap();
    let updated_cleared = meta
        .update_saved_query(
            clear_req.id.as_deref().unwrap(),
            clear_req.conn_id.as_deref(),
            &clear_req.title,
            &clear_req.sql_text,
            clear_req.folder.as_ref().map(|o| o.as_deref()),
            clear_req.pinned,
        )
        .unwrap();
    assert_eq!(updated_cleared.folder, None);
    assert!(!updated_cleared.pinned);
}
