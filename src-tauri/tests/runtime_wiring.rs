use rivet_db_lib::api::protocol_v1::{ErrorCode, ValueEnvelopeV2};
use rivet_db_lib::api::schema::{ColumnDraft, MigrationPlanRequest, SchemaDraft};
use rivet_db_lib::commands::schema::{execute_ddl_with_stores, DdlExecuteRequest};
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

    // Issue both a WriteCapability AND a single-row PII reveal token on gen=1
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

    // Bump generation (simulating reconnect) -> cascades to CapabilityStore AND DefaultMaskingPolicy!
    let next_gen = registry
        .bump_generation("conn-prod", GenerationReason::Reconnect)
        .unwrap();
    assert_eq!(next_gen.0, 2);

    // 1. Old WriteCapability MUST be rejected immediately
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

    // 2. Old PII reveal token MUST be rejected immediately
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
fn ddl_execute_and_scoped_file_registry_enforce_security_boundaries_end_to_end() {
    let dir = tempdir().unwrap();
    let data_db = dir.path().join("ddl_target.db");
    let meta_db = dir.path().join("rivet_meta.db");
    let _ = rusqlite::Connection::open(&data_db).unwrap();

    // 1. ScopedFileRegistry issues opaque handles and rejects traversal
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

    // 2. DDL execution enforces capability on read-only connection, executes SQLite CREATE TABLE, and seals AEAD audit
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

    let cap_store = InMemoryCapabilityStore::new();
    let audit_store = SqliteAuditStore::open(&meta_db, 30).unwrap();

    let plan_req = MigrationPlanRequest {
        conn_id: saved.id.clone(),
        generation: 1,
        dry_run: false,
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

    // Missing capability on PROD/read-only connection MUST fail closed with FORBIDDEN
    let no_cap_err = execute_ddl_with_stores(
        "main",
        &registry,
        &cap_store,
        &audit_store,
        DdlExecuteRequest {
            plan_request: plan_req.clone(),
            owner_id: "tab-schema".into(),
            write_capability: None,
            confirmed_table_name: None,
        },
    )
    .unwrap_err();
    assert_eq!(no_cap_err.code, ErrorCode::Forbidden);

    // With valid `ddl` WriteCapability -> executes CREATE TABLE and writes committed AEAD audit record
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

    let exec_ok = execute_ddl_with_stores(
        "main",
        &registry,
        &cap_store,
        &audit_store,
        DdlExecuteRequest {
            plan_request: plan_req,
            owner_id: "tab-schema".into(),
            write_capability: Some(ddl_cap.token_id),
            confirmed_table_name: None,
        },
    )
    .expect("DDL execution with valid capability should succeed");
    assert_eq!(exec_ok.executed_statements, 1);
    assert_eq!(
        audit_store
            .record_status(&exec_ok.audit_id)
            .unwrap()
            .as_deref(),
        Some("committed")
    );

    // Confirm table genuinely exists in SQLite
    let conn = rusqlite::Connection::open(&data_db).unwrap();
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='invoices'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 1);
}
