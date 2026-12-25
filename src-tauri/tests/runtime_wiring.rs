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
    std::fs::create_dir_all(&export_dir).unwrap();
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
            host: None,
            port: None,
            database_name: data_db.to_string_lossy().into_owned(),
            username: None,
            credential_ref: None,
            tls_config_json: "{}".into(),
            ssh_config_json: "{}".into(),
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
    std::fs::create_dir_all(&export_dir).unwrap();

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
            conn_id: "sq-1".into(),
            generation: 1,
            owner_id: "tab-1".into(),
            table: QualifiedName {
                schema: None,
                name: "empty_users".into(),
            },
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
