use rivet_db_lib::api::protocol_v1::ErrorCode;
use rivet_db_lib::api::transfer::ExportMaskMode;
use rivet_db_lib::commands::data_sync::{
    execute_data_sync_with_stores, preview_data_diff_with_stores, ColumnMapping,
    DataDiffPreviewRequest, DataDiffRowKind, DataSyncExecuteRequest, DataSyncMode,
};
use rivet_db_lib::commands::transfer::TransferTaskRegistry;
use rivet_db_lib::drivers::lease::ConnectionRegistry;
use rivet_db_lib::drivers::sqlite::SqliteDriver;
use rivet_db_lib::drivers::{
    ConnectionGeneration, DriverConnectionConfig, EngineDriver, EngineKind,
};
use rivet_db_lib::security::capability::{
    CapabilityScope, CapabilityStore, InMemoryCapabilityStore, ReauthToken, UnlockRequest,
};
use rivet_db_lib::security::masking::DefaultMaskingPolicy;
use rivet_db_lib::security::sql_guard::QualifiedName;
use rivet_db_lib::storage::audit_store::SqliteAuditStore;
use rivet_db_lib::storage::meta::Environment;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tempfile::tempdir;

fn register_sqlite(registry: &ConnectionRegistry, conn_id: &str, db_path: &Path, env: Environment) {
    let drv = SqliteDriver::new();
    drv.register_local_path(conn_id, db_path.to_path_buf());
    registry
        .register_with_environment(
            DriverConnectionConfig {
                conn_id: conn_id.to_string(),
                engine: EngineKind::Sqlite,
                database: db_path.to_string_lossy().into_owned(),
                default_schema: Some("main".into()),
                read_only: env == Environment::Prod,
                ..Default::default()
            },
            env,
            Arc::new(EngineDriver::Sqlite(drv)),
        )
        .expect("register sqlite");
}

#[tokio::test]
async fn p1_cross_connection_data_diff_and_sync_enforce_precision_masking_prod_and_mirror_confirmation(
) {
    let dir = tempdir().unwrap();
    let prod_db = dir.path().join("prod_source.db");
    let dev_db = dir.path().join("dev_target.db");
    let meta_db = dir.path().join("meta.db");

    // Seed PROD source DB with 19-digit snowflake BIGINT, high-precision DECIMAL text, and PII
    {
        let conn = rusqlite::Connection::open(&prod_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE accounts (
                id INTEGER PRIMARY KEY,
                snowflake_id INTEGER NOT NULL,
                email TEXT NOT NULL,
                api_token TEXT NOT NULL,
                balance TEXT NOT NULL
            );
            INSERT INTO accounts VALUES (1, 900719925474099301, 'alice@prod.example.com', 'sk-prod-111', '12345678901234567890.1234567890');
            INSERT INTO accounts VALUES (2, 900719925474099302, 'bob@prod.example.com', 'sk-prod-222', '500.00');",
        )
        .unwrap();
    }

    // Seed DEV target DB with:
    // - id=1 unchanged except balance differs (should be UPDATE)
    // - id=2 missing (should be INSERT)
    // - id=3 target-only extra row (should be DELETE in FullMirror)
    {
        let conn = rusqlite::Connection::open(&dev_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE accounts (
                id INTEGER PRIMARY KEY,
                snowflake_id INTEGER NOT NULL,
                email TEXT NOT NULL,
                api_token TEXT NOT NULL,
                balance TEXT NOT NULL
            );
            INSERT INTO accounts VALUES (1, 900719925474099301, 'alice@prod.example.com', 'sk-prod-111', '12345678901234567890.0000000000');
            INSERT INTO accounts VALUES (3, 900719925474099303, 'charlie@dev.local', 'sk-dev-333', '99.99');",
        )
        .unwrap();
    }

    let registry = ConnectionRegistry::new();
    register_sqlite(&registry, "conn-prod", &prod_db, Environment::Prod);
    register_sqlite(&registry, "conn-dev", &dev_db, Environment::Dev);

    let capabilities = InMemoryCapabilityStore::new();
    let masking = DefaultMaskingPolicy::new();
    let audit = SqliteAuditStore::open(&meta_db, 30).unwrap();
    let transfers = TransferTaskRegistry::new();

    // 1. Lossless Data Diff Preview (PROD -> DEV)
    let preview = preview_data_diff_with_stores(
        &registry,
        &masking,
        DataDiffPreviewRequest {
            source_conn_id: "conn-prod".into(),
            source_generation: 1,
            source_table: QualifiedName {
                schema: Some("main".into()),
                name: "accounts".into(),
            },
            target_conn_id: "conn-dev".into(),
            target_generation: 1,
            target_table: QualifiedName {
                schema: Some("main".into()),
                name: "accounts".into(),
            },
            owner_id: "ops-tab".into(),
            key_columns: vec![],
            column_mappings: vec![],
            max_rows: None,
            sample_limit: None,
        },
    )
    .await
    .expect("data diff preview should succeed");

    assert_eq!(preview.key_columns, vec!["id"]);
    assert_eq!(preview.insert_count, 1);
    assert_eq!(preview.update_count, 1);
    assert_eq!(preview.delete_count, 1);
    assert_eq!(preview.unchanged_count, 0);
    assert!(preview.source_is_prod);
    assert!(!preview.target_is_prod);
    assert!(preview.cross_env_masking_recommended);
    assert!(!preview.target_requires_write_capability);

    // Verify preview samples NEVER expose unmasked email or secret token
    let sample_json = serde_json::to_string(&preview.samples).unwrap();
    assert!(!sample_json.contains("alice@prod.example.com"));
    assert!(!sample_json.contains("sk-prod-111"));
    assert!(sample_json.contains("[MASKED_SECRET]"));
    assert!(preview.samples.iter().any(|s| {
        s.kind == DataDiffRowKind::Update && s.changed_columns == vec!["balance".to_string()]
    }));

    // 2. Unmasked sync from PROD source WITHOUT source export_unmasked capability MUST fail
    let err_unmasked = execute_data_sync_with_stores(
        "main",
        &registry,
        &capabilities,
        &masking,
        &audit,
        &transfers,
        DataSyncExecuteRequest {
            task_id: None,
            revision: preview.revision.clone(),
            source_conn_id: "conn-prod".into(),
            source_generation: 1,
            source_table: QualifiedName {
                schema: Some("main".into()),
                name: "accounts".into(),
            },
            target_conn_id: "conn-dev".into(),
            target_generation: 1,
            target_table: QualifiedName {
                schema: Some("main".into()),
                name: "accounts".into(),
            },
            owner_id: "ops-tab".into(),
            mode: DataSyncMode::UpsertSync,
            key_columns: vec![],
            column_mappings: vec![],
            truncate_target_first: false,
            mask_mode: ExportMaskMode::UnmaskedAuthorized,
            source_write_capability: None,
            target_write_capability: None,
            confirmed_target_name: None,
            max_rows: None,
        },
    )
    .await
    .expect_err("unmasked sync from PROD without source capability must be denied");
    assert_eq!(err_unmasked.code, ErrorCode::PiiRevealDenied);

    // 3. FullMirror without exact target table confirmation MUST fail
    let err_confirm = execute_data_sync_with_stores(
        "main",
        &registry,
        &capabilities,
        &masking,
        &audit,
        &transfers,
        DataSyncExecuteRequest {
            task_id: None,
            revision: preview.revision.clone(),
            source_conn_id: "conn-prod".into(),
            source_generation: 1,
            source_table: QualifiedName {
                schema: Some("main".into()),
                name: "accounts".into(),
            },
            target_conn_id: "conn-dev".into(),
            target_generation: 1,
            target_table: QualifiedName {
                schema: Some("main".into()),
                name: "accounts".into(),
            },
            owner_id: "ops-tab".into(),
            mode: DataSyncMode::FullMirror,
            key_columns: vec![],
            column_mappings: vec![],
            truncate_target_first: false,
            mask_mode: ExportMaskMode::Masked,
            source_write_capability: None,
            target_write_capability: None,
            confirmed_target_name: Some("wrong_table".into()),
            max_rows: None,
        },
    )
    .await
    .expect_err("FullMirror without exact target table name confirmation must fail");
    assert_eq!(err_confirm.code, ErrorCode::SqlWriteBlocked);

    // 4. Execute FullMirror PROD -> DEV in Masked mode with exact confirmation -> succeeds atomically!
    let mirror = DataSyncExecuteRequest {
        task_id: None,
        revision: preview.revision.clone(),
        source_conn_id: "conn-prod".into(),
        source_generation: 1,
        source_table: QualifiedName {
            schema: Some("main".into()),
            name: "accounts".into(),
        },
        target_conn_id: "conn-dev".into(),
        target_generation: 1,
        target_table: QualifiedName {
            schema: Some("main".into()),
            name: "accounts".into(),
        },
        owner_id: "ops-tab".into(),
        mode: DataSyncMode::FullMirror,
        key_columns: vec![],
        column_mappings: vec![],
        truncate_target_first: false,
        mask_mode: ExportMaskMode::Masked,
        source_write_capability: None,
        target_write_capability: None,
        confirmed_target_name: Some("accounts".into()),
        max_rows: None,
    };
    let sync = |request| {
        execute_data_sync_with_stores(
            "main",
            &registry,
            &capabilities,
            &masking,
            &audit,
            &transfers,
            request,
        )
    };
    // A confirmed mirror still must not use a partial or ambiguous comparison.
    for (limit, keys, truncate) in [
        (Some(1), vec![], true),
        (Some(1), vec![], false),
        (None, vec!["api_token".into()], true),
    ] {
        if !keys.is_empty() {
            rusqlite::Connection::open(&prod_db)
                .unwrap()
                .execute("UPDATE accounts SET api_token='sk-prod-111' WHERE id=2", [])
                .unwrap();
        }
        let err = sync(DataSyncExecuteRequest {
            max_rows: limit,
            key_columns: keys,
            truncate_target_first: truncate,
            ..mirror.clone()
        })
        .await
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::Conflict);
        assert!(transfers.list_active(None).is_empty());
        let ids: String = rusqlite::Connection::open(&dev_db)
            .unwrap()
            .query_row(
                "SELECT group_concat(id) FROM (SELECT id FROM accounts ORDER BY id)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ids, "1,3");
    }
    rusqlite::Connection::open(&prod_db)
        .unwrap()
        .execute("UPDATE accounts SET api_token='sk-prod-222' WHERE id=2", [])
        .unwrap();
    // Same row count and keys, but one value changed since the preview.
    let db = rusqlite::Connection::open(&prod_db).unwrap();
    db.execute("UPDATE accounts SET balance='502.00' WHERE id=2", [])
        .unwrap();
    assert_eq!(
        sync(mirror.clone()).await.unwrap_err().code,
        ErrorCode::Conflict
    );
    db.execute("UPDATE accounts SET balance='500.00' WHERE id=2", [])
        .unwrap();
    let sync_ok = sync(mirror)
        .await
        .expect("confirmed Masked FullMirror PROD->DEV should succeed");

    assert!(!sync_ok.cancelled);
    assert_eq!(sync_ok.inserted, 1);
    assert_eq!(sync_ok.updated, 1);
    assert_eq!(sync_ok.deleted, 1);
    assert_eq!(
        audit.record_status(&sync_ok.audit_id).unwrap().as_deref(),
        Some("committed")
    );

    // Verify DEV target has exact 19-digit snowflake & 38-digit decimal, masked PII, and id=3 deleted!
    let dev_conn = rusqlite::Connection::open(&dev_db).unwrap();
    let total_rows: i64 = dev_conn
        .query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get(0))
        .unwrap();
    assert_eq!(total_rows, 2);

    let (sf1, email1, tok1, bal1): (i64, String, String, String) = dev_conn
        .query_row(
            "SELECT snowflake_id, email, api_token, balance FROM accounts WHERE id = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap();
    assert_eq!(sf1, 900719925474099301);
    assert_eq!(bal1, "12345678901234567890.1234567890");
    assert_ne!(email1, "alice@prod.example.com");
    assert!(email1.contains("***"));
    assert_eq!(tok1, "[MASKED_SECRET]");

    // 5. Reverse direction (DEV -> PROD) MUST be blocked without target WriteCapability, then succeed with it
    let reverse = preview_data_diff_with_stores(
        &registry,
        &masking,
        DataDiffPreviewRequest {
            source_conn_id: "conn-dev".into(),
            source_generation: 1,
            source_table: QualifiedName {
                schema: Some("main".into()),
                name: "accounts".into(),
            },
            target_conn_id: "conn-prod".into(),
            target_generation: 1,
            target_table: QualifiedName {
                schema: Some("main".into()),
                name: "accounts".into(),
            },
            owner_id: "ops-tab".into(),
            key_columns: vec![],
            column_mappings: vec![],
            max_rows: None,
            sample_limit: None,
        },
    )
    .await
    .unwrap();
    let err_prod_target = execute_data_sync_with_stores(
        "main",
        &registry,
        &capabilities,
        &masking,
        &audit,
        &transfers,
        DataSyncExecuteRequest {
            task_id: None,
            revision: reverse.revision.clone(),
            source_conn_id: "conn-dev".into(),
            source_generation: 1,
            source_table: QualifiedName {
                schema: Some("main".into()),
                name: "accounts".into(),
            },
            target_conn_id: "conn-prod".into(),
            target_generation: 1,
            target_table: QualifiedName {
                schema: Some("main".into()),
                name: "accounts".into(),
            },
            owner_id: "ops-tab".into(),
            mode: DataSyncMode::MigrateAppend,
            key_columns: vec![],
            column_mappings: vec![],
            truncate_target_first: false,
            mask_mode: ExportMaskMode::UnmaskedAuthorized,
            source_write_capability: None,
            target_write_capability: None,
            confirmed_target_name: None,
            max_rows: None,
        },
    )
    .await
    .expect_err("syncing into PROD without target WriteCapability must fail");
    assert_eq!(err_prod_target.code, ErrorCode::Forbidden);

    let prod_cap = capabilities
        .issue(UnlockRequest {
            conn_id: "conn-prod".into(),
            generation: ConnectionGeneration(1),
            owner_id: "ops-tab".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                import: true,
                sql_write: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(300),
            reason: "p1 data sync test".into(),
            ticket: "CHG-SYNC-1".into(),
            reauth_token: ReauthToken::new("ok"),
        })
        .unwrap();

    let prod_sync_ok = execute_data_sync_with_stores(
        "main",
        &registry,
        &capabilities,
        &masking,
        &audit,
        &transfers,
        DataSyncExecuteRequest {
            task_id: None,
            revision: reverse.revision.clone(),
            source_conn_id: "conn-dev".into(),
            source_generation: 1,
            source_table: QualifiedName {
                schema: Some("main".into()),
                name: "accounts".into(),
            },
            target_conn_id: "conn-prod".into(),
            target_generation: 1,
            target_table: QualifiedName {
                schema: Some("main".into()),
                name: "accounts".into(),
            },
            owner_id: "ops-tab".into(),
            mode: DataSyncMode::MigrateAppend,
            key_columns: vec![],
            column_mappings: vec![],
            truncate_target_first: false,
            mask_mode: ExportMaskMode::UnmaskedAuthorized,
            source_write_capability: None,
            target_write_capability: Some(prod_cap.token_id),
            confirmed_target_name: None,
            max_rows: None,
        },
    )
    .await
    .expect("authorized MigrateAppend into PROD should succeed");
    assert_eq!(prod_sync_ok.inserted, 0);
    assert_eq!(prod_sync_ok.deleted, 0);
}

#[tokio::test]
async fn p1_data_sync_supports_explicit_cross_column_name_mappings() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("remap.db");
    let meta_db = dir.path().join("meta.db");

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE legacy_customers (
                cust_id INTEGER PRIMARY KEY,
                mail_addr TEXT NOT NULL,
                total_amt TEXT NOT NULL
            );
            INSERT INTO legacy_customers VALUES (10, 'old@example.com', '120.50');
            INSERT INTO legacy_customers VALUES (20, 'new@example.com', '888.88');

            CREATE TABLE modern_accounts (
                account_id INTEGER PRIMARY KEY,
                contact_email TEXT NOT NULL,
                balance TEXT NOT NULL
            );
            INSERT INTO modern_accounts VALUES (10, 'old@example.com', '100.00');",
        )
        .unwrap();
    }

    let registry = ConnectionRegistry::new();
    register_sqlite(&registry, "remap-dev", &db_path, Environment::Dev);

    let capabilities = InMemoryCapabilityStore::new();
    let masking = DefaultMaskingPolicy::new();
    let audit = SqliteAuditStore::open(&meta_db, 30).unwrap();
    let transfers = TransferTaskRegistry::new();

    let mappings = vec![
        ColumnMapping {
            source_column: "cust_id".into(),
            target_column: "account_id".into(),
        },
        ColumnMapping {
            source_column: "mail_addr".into(),
            target_column: "contact_email".into(),
        },
        ColumnMapping {
            source_column: "total_amt".into(),
            target_column: "balance".into(),
        },
    ];

    let diff = preview_data_diff_with_stores(
        &registry,
        &masking,
        DataDiffPreviewRequest {
            source_conn_id: "remap-dev".into(),
            source_generation: 1,
            source_table: QualifiedName {
                schema: Some("main".into()),
                name: "legacy_customers".into(),
            },
            target_conn_id: "remap-dev".into(),
            target_generation: 1,
            target_table: QualifiedName {
                schema: Some("main".into()),
                name: "modern_accounts".into(),
            },
            owner_id: "ops-tab".into(),
            key_columns: vec!["account_id".into()],
            column_mappings: mappings.clone(),
            max_rows: None,
            sample_limit: None,
        },
    )
    .await
    .expect("custom column mapping diff should succeed");

    assert_eq!(diff.insert_count, 1);
    assert_eq!(diff.update_count, 1);
    assert_eq!(diff.delete_count, 0);

    let sync = execute_data_sync_with_stores(
        "main",
        &registry,
        &capabilities,
        &masking,
        &audit,
        &transfers,
        DataSyncExecuteRequest {
            task_id: None,
            revision: diff.revision.clone(),
            source_conn_id: "remap-dev".into(),
            source_generation: 1,
            source_table: QualifiedName {
                schema: Some("main".into()),
                name: "legacy_customers".into(),
            },
            target_conn_id: "remap-dev".into(),
            target_generation: 1,
            target_table: QualifiedName {
                schema: Some("main".into()),
                name: "modern_accounts".into(),
            },
            owner_id: "ops-tab".into(),
            mode: DataSyncMode::UpsertSync,
            key_columns: vec!["account_id".into()],
            column_mappings: mappings,
            truncate_target_first: false,
            mask_mode: ExportMaskMode::UnmaskedAuthorized,
            source_write_capability: None,
            target_write_capability: None,
            confirmed_target_name: None,
            max_rows: None,
        },
    )
    .await
    .expect("custom column mapping sync should succeed");

    assert_eq!(sync.inserted, 1);
    assert_eq!(sync.updated, 1);

    let verify = rusqlite::Connection::open(&db_path).unwrap();
    let bal10: String = verify
        .query_row(
            "SELECT balance FROM modern_accounts WHERE account_id = 10",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let mail20: String = verify
        .query_row(
            "SELECT contact_email FROM modern_accounts WHERE account_id = 20",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(bal10, "120.50");
    assert_eq!(mail20, "new@example.com");
}
