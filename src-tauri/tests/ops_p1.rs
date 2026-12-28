use rivet_db_lib::api::protocol_v1::{ErrorCode, ValueEnvelopeV2};
use rivet_db_lib::api::transfer::ExportMaskMode;
use rivet_db_lib::commands::ops::{
    cancel_activity_target_with_stores, capture_activity_snapshot_with_stores,
    delete_pii_rule_with_stores, execute_logical_backup_with_stores, execute_restore_with_stores,
    export_audit_report_with_stores, preview_restore_with_stores, save_pii_rule_with_stores,
    ActivityCancelRequest, ActivityCancelTargetKind, AuditExportFormat, AuditExportRequest,
    BackupRequest, PiiRuleSaveRequest, RestoreExecuteRequest, RestorePreviewRequest,
};
use rivet_db_lib::commands::transaction::{SqlTransactionManager, SqlTxBaseRequest};
use rivet_db_lib::commands::transfer::TransferTaskRegistry;
use rivet_db_lib::drivers::lease::ConnectionRegistry;
use rivet_db_lib::drivers::sqlite::SqliteDriver;
use rivet_db_lib::drivers::{
    ColumnMeta, ConnectionGeneration, DriverConnectionConfig, EngineDriver, EngineKind,
};
use rivet_db_lib::security::audit::{AuditAction, AuditRecordInput, AuditSink, AuditStatus};
use rivet_db_lib::security::capability::{
    CapabilityScope, CapabilityStore, InMemoryCapabilityStore, ReauthToken, UnlockRequest,
};
use rivet_db_lib::security::masking::{
    DefaultMaskingPolicy, MaskAction, MaskingContext, MaskingPolicy, OwnedRow, PiiClass,
};
use rivet_db_lib::storage::audit_store::{AuditListFilter, SqliteAuditStore};
use rivet_db_lib::storage::meta::{Environment, MetaStore};
use rivet_db_lib::storage::paths::{ScopedFilePurpose, ScopedFileRegistry};
use rivet_db_lib::tasks::{AclPolicy, TaskManager};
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
async fn p1_logical_backup_and_transactional_restore_enforce_masking_prod_guard_and_confirmation() {
    let dir = tempdir().unwrap();
    let src_db = dir.path().join("source.db");
    let dst_db = dir.path().join("target_prod.db");
    let meta_db = dir.path().join("meta.db");
    let export_root = dir.path().join("exports");
    std::fs::create_dir_all(&export_root).unwrap();
    std::fs::create_dir_all(export_root.join("backups")).unwrap();

    // Seed source SQLite DB with PII + high-precision decimal text
    {
        let conn = rusqlite::Connection::open(&src_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE users (
                id INTEGER PRIMARY KEY,
                email TEXT NOT NULL,
                secret_token TEXT NOT NULL,
                balance TEXT NOT NULL
            );
            INSERT INTO users (id, email, secret_token, balance)
            VALUES (1, 'alice@example.com', 'sk-live-supersecret123', '99999999999999999999.123456789');
            CREATE INDEX idx_users_email ON users(email);",
        )
        .unwrap();
    }
    // Create empty target PROD SQLite DB
    {
        let _ = rusqlite::Connection::open(&dst_db).unwrap();
    }

    let registry = ConnectionRegistry::new();
    register_sqlite(&registry, "src-dev", &src_db, Environment::Dev);
    register_sqlite(&registry, "dst-prod", &dst_db, Environment::Prod);

    let capabilities = InMemoryCapabilityStore::new();
    let masking = DefaultMaskingPolicy::new();
    let audit = SqliteAuditStore::open(&meta_db, 30).unwrap();
    let scoped = ScopedFileRegistry::new();
    let transfers = TransferTaskRegistry::new();

    // 1. Masked logical backup succeeds without WriteCapability and masks PII
    let masked_handle = scoped
        .register_for_purpose_under(
            &export_root,
            Path::new("backups/masked.sql"),
            ScopedFilePurpose::ExportDestination,
        )
        .unwrap();
    let masked_res = execute_logical_backup_with_stores(
        "main",
        &registry,
        &capabilities,
        &masking,
        &audit,
        &scoped,
        &transfers,
        BackupRequest {
            task_id: None,
            conn_id: "src-dev".into(),
            generation: 1,
            owner_id: "ops-tab".into(),
            destination_handle: masked_handle,
            tables: vec![],
            include_schema: true,
            include_data: true,
            drop_if_exists: true,
            mask_mode: ExportMaskMode::Masked,
            write_capability: None,
        },
    )
    .await
    .expect("masked backup should succeed");

    assert!(!masked_res.cancelled);
    assert_eq!(masked_res.tables_backed_up, 1);
    assert_eq!(masked_res.rows_written, 1);
    assert_eq!(
        audit
            .record_status(&masked_res.audit_id)
            .unwrap()
            .as_deref(),
        Some("committed")
    );
    let masked_sql = std::fs::read_to_string(masked_res.destination_path.unwrap()).unwrap();
    assert!(masked_sql.contains("DROP TABLE IF EXISTS \"users\";"));
    assert!(masked_sql.contains("CREATE TABLE users"));
    assert!(masked_sql.contains("CREATE INDEX idx_users_email"));
    assert!(masked_sql.contains("99999999999999999999.123456789"));
    assert!(!masked_sql.contains("alice@example.com"));
    assert!(!masked_sql.contains("sk-live-supersecret123"));
    assert!(masked_sql.contains("[MASKED_SECRET]"));

    // 2. Unmasked backup DENIED without WriteCapability
    let denied_handle = scoped
        .register_for_purpose_under(
            &export_root,
            Path::new("backups/unmasked_denied.sql"),
            ScopedFilePurpose::ExportDestination,
        )
        .unwrap();
    let err = execute_logical_backup_with_stores(
        "main",
        &registry,
        &capabilities,
        &masking,
        &audit,
        &scoped,
        &transfers,
        BackupRequest {
            task_id: None,
            conn_id: "src-dev".into(),
            generation: 1,
            owner_id: "ops-tab".into(),
            destination_handle: denied_handle,
            tables: vec![],
            include_schema: true,
            include_data: true,
            drop_if_exists: true,
            mask_mode: ExportMaskMode::UnmaskedAuthorized,
            write_capability: None,
        },
    )
    .await
    .expect_err("unmasked backup without capability must be denied");
    assert_eq!(err.code, ErrorCode::PiiRevealDenied);

    // More rows than the historical 25,000 statement ceiling must round-trip.
    rusqlite::Connection::open(&src_db)
        .unwrap()
        .execute_batch(
            "WITH RECURSIVE ids(n) AS (SELECT 3 UNION ALL SELECT n+1 FROM ids WHERE n<25002)
         INSERT INTO users SELECT n,'a','b','多行;测试' FROM ids;",
        )
        .unwrap();
    // 3. Unmasked backup SUCCEEDS with valid export_unmasked WriteCapability
    let src_cap = capabilities
        .issue(UnlockRequest {
            conn_id: "src-dev".into(),
            generation: ConnectionGeneration(1),
            owner_id: "ops-tab".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                export_unmasked: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(300),
            reason: "p1 unmasked backup test".into(),
            ticket: "CHG-P1-1".into(),
            reauth_token: ReauthToken::new("ok"),
        })
        .unwrap();
    let unmasked_handle = scoped
        .register_for_purpose_under(
            &export_root,
            Path::new("backups/unmasked.sql"),
            ScopedFilePurpose::ExportDestination,
        )
        .unwrap();
    let unmasked_res = execute_logical_backup_with_stores(
        "main",
        &registry,
        &capabilities,
        &masking,
        &audit,
        &scoped,
        &transfers,
        BackupRequest {
            task_id: None,
            conn_id: "src-dev".into(),
            generation: 1,
            owner_id: "ops-tab".into(),
            destination_handle: unmasked_handle,
            tables: vec![],
            include_schema: true,
            include_data: true,
            drop_if_exists: true,
            mask_mode: ExportMaskMode::UnmaskedAuthorized,
            write_capability: Some(src_cap.token_id),
        },
    )
    .await
    .expect("authorized unmasked backup should succeed");
    let unmasked_path = unmasked_res.destination_path.unwrap();
    let unmasked_sql = std::fs::read_to_string(&unmasked_path).unwrap();
    assert!(unmasked_sql.contains("alice@example.com"));

    // 4. Register backup file as ImportSource & preview against PROD target
    let import_handle = scoped
        .register_for_purpose_under(
            &export_root,
            Path::new("backups/unmasked.sql"),
            ScopedFilePurpose::ImportSource,
        )
        .unwrap();
    let preview = preview_restore_with_stores(
        &registry,
        &scoped,
        &RestorePreviewRequest {
            conn_id: "dst-prod".into(),
            generation: 1,
            source_handle: import_handle.clone(),
        },
    )
    .expect("restore preview should succeed");
    assert!(preview.requires_write_capability);
    assert!(preview.requires_confirmation);
    assert_eq!(preview.confirmation_target, "dst-prod");
    assert!(preview.dangerous_count >= 1);
    assert!(preview.ddl_count >= 2);
    assert!(preview.dml_count >= 1);
    // Sample statements must redact raw email literal!
    assert!(!preview
        .sample_statements
        .iter()
        .any(|s| s.contains("alice@example.com")));

    // 5. Restore to PROD blocked without WriteCapability
    let prod_block = execute_restore_with_stores(
        "main",
        &registry,
        &capabilities,
        &audit,
        &scoped,
        &transfers,
        RestoreExecuteRequest {
            task_id: None,
            conn_id: "dst-prod".into(),
            generation: 1,
            owner_id: "ops-tab".into(),
            source_handle: import_handle.clone(),
            write_capability: None,
            confirmed_target_name: Some("dst-prod".into()),
        },
    )
    .await
    .expect_err("PROD restore without capability must fail");
    assert_eq!(prod_block.code, ErrorCode::Forbidden);

    // 6. Grant PROD WriteCapability, but omit destructive confirmation -> blocked & handle retained
    let dst_cap = capabilities
        .issue(UnlockRequest {
            conn_id: "dst-prod".into(),
            generation: ConnectionGeneration(1),
            owner_id: "ops-tab".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                import: true,
                ddl: true,
                sql_write: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(300),
            reason: "p1 restore test".into(),
            ticket: "CHG-P1-2".into(),
            reauth_token: ReauthToken::new("ok"),
        })
        .unwrap();

    let confirm_block = execute_restore_with_stores(
        "main",
        &registry,
        &capabilities,
        &audit,
        &scoped,
        &transfers,
        RestoreExecuteRequest {
            task_id: None,
            conn_id: "dst-prod".into(),
            generation: 1,
            owner_id: "ops-tab".into(),
            source_handle: import_handle.clone(),
            write_capability: Some(dst_cap.token_id.clone()),
            confirmed_target_name: Some("wrong-conn".into()),
        },
    )
    .await
    .expect_err("destructive restore without exact target confirmation must fail");
    assert_eq!(confirm_block.code, ErrorCode::SqlWriteBlocked);

    // 7. Execute restore with exact confirmation -> succeeds atomically & commits AEAD audit
    let restore_ok = execute_restore_with_stores(
        "main",
        &registry,
        &capabilities,
        &audit,
        &scoped,
        &transfers,
        RestoreExecuteRequest {
            task_id: None,
            conn_id: "dst-prod".into(),
            generation: 1,
            owner_id: "ops-tab".into(),
            source_handle: import_handle,
            write_capability: Some(dst_cap.token_id.clone()),
            confirmed_target_name: Some("dst-prod".into()),
        },
    )
    .await
    .expect("authorized confirmed restore must succeed");
    assert!(!restore_ok.cancelled);
    assert!(restore_ok.statements_executed >= 4);
    assert_eq!(
        audit
            .record_status(&restore_ok.audit_id)
            .unwrap()
            .as_deref(),
        Some("committed")
    );

    // Verify restored data in dst_db
    let verify_conn = rusqlite::Connection::open(&dst_db).unwrap();
    let (email, balance): (String, String) = verify_conn
        .query_row("SELECT email, balance FROM users WHERE id = 1", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!(email, "alice@example.com");
    assert_eq!(balance, "99999999999999999999.123456789");

    let last: String = verify_conn
        .query_row("SELECT balance FROM users WHERE id=25002", [], |r| r.get(0))
        .unwrap();
    assert_eq!(last, "多行;测试");
    // 8. Transactional rollback test: valid INSERT followed by duplicate PK failure rolls back BOTH
    let bad_path = export_root.join("backups/bad_restore.sql");
    std::fs::write(
        &bad_path,
        "INSERT INTO users (id, email, secret_token, balance) VALUES (2, 'bob@example.com', 'tok', '10.00');\n\
         INSERT INTO users (id, email, secret_token, balance) VALUES (1, 'dup@example.com', 'tok', '20.00');\n",
    )
    .unwrap();
    let bad_handle = scoped
        .register_for_purpose_under(
            &export_root,
            Path::new("backups/bad_restore.sql"),
            ScopedFilePurpose::ImportSource,
        )
        .unwrap();
    let rollback_err = execute_restore_with_stores(
        "main",
        &registry,
        &capabilities,
        &audit,
        &scoped,
        &transfers,
        RestoreExecuteRequest {
            task_id: None,
            conn_id: "dst-prod".into(),
            generation: 1,
            owner_id: "ops-tab".into(),
            source_handle: bad_handle,
            write_capability: Some(dst_cap.token_id),
            confirmed_target_name: None,
        },
    )
    .await
    .expect_err("duplicate PK in restore script must fail and roll back");
    assert_eq!(rollback_err.code, ErrorCode::InvalidSql);

    let count_after_rb: i64 = verify_conn
        .query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))
        .unwrap();
    assert_eq!(
        count_after_rb, 25001,
        "row id=2 must be rolled back when statement #2 fails"
    );
}

#[test]
fn p1_aead_audit_viewer_verifies_tags_and_detects_tampering() {
    let dir = tempdir().unwrap();
    let meta_db = dir.path().join("meta.db");
    let audit = SqliteAuditStore::open(&meta_db, 30).unwrap();

    let before_sealed = audit
        .seal_payload(
            br#"{"sql":"UPDATE users SET email='alice@example.com'","token":"sk-secret999"}"#,
        )
        .unwrap();
    let after_sealed = audit.seal_payload(br#"{"affected":1}"#).unwrap();
    audit
        .append(AuditRecordInput {
            audit_id: "audit-p1-001".into(),
            conn_id: "conn-alpha".into(),
            generation: 2,
            owner_id_hash: "fnv1a64:deadbeef".into(),
            action: AuditAction::Ddl,
            request_hash: "fnv1a64:cafebabe".into(),
            target: None,
            before: Some(before_sealed),
            after: Some(after_sealed),
            metadata: serde_json::json!({"operation": "schema_alter"}),
            status: AuditStatus::Committed,
        })
        .unwrap();

    let page = audit
        .list_records(&AuditListFilter {
            action: Some("ddl".into()),
            status: Some("committed".into()),
            search: Some("schema_alter".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(page.total_count, 1);
    assert_eq!(page.records[0].id, "audit-p1-001");

    // Inspect intact record: AEAD verification passes AND sensitive literals are redacted
    let detail = audit.inspect_record("audit-p1-001").unwrap().unwrap();
    assert!(detail.integrity_verified);
    assert!(detail.verification_error.is_none());
    let before_text = detail.before_preview.unwrap();
    assert!(!before_text.contains("alice@example.com"));
    assert!(!before_text.contains("sk-secret999"));

    // Tamper 1 byte of before_ciphertext directly in SQLite -> AEAD verification MUST fail!
    {
        let raw_conn = rusqlite::Connection::open(&meta_db).unwrap();
        let mut ct: Vec<u8> = raw_conn
            .query_row(
                "SELECT before_ciphertext FROM audit_records WHERE id = 'audit-p1-001'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let last = ct.len() - 1;
        ct[last] ^= 0xFF;
        raw_conn
            .execute(
                "UPDATE audit_records SET before_ciphertext = ?1 WHERE id = 'audit-p1-001'",
                rusqlite::params![ct],
            )
            .unwrap();
    }

    let tampered = audit.inspect_record("audit-p1-001").unwrap().unwrap();
    assert!(!tampered.integrity_verified);
    assert!(tampered.verification_error.is_some());
    assert!(tampered.before_preview.is_none());
}

#[test]
fn p1_custom_pii_rules_persist_and_enforce_live_without_weakening_secrets() {
    let dir = tempdir().unwrap();
    let meta = MetaStore::open(dir.path().join("meta.db")).unwrap();
    let masking = DefaultMaskingPolicy::new();

    let saved = save_pii_rule_with_stores(
        &meta,
        &masking,
        PiiRuleSaveRequest {
            conn_id: None,
            table_name: "orders".into(),
            column_name: "coupon_code".into(),
            pii_class: PiiClass::Phone,
            mask_strategy: "default".into(),
            enabled: true,
        },
    )
    .expect("save custom PII rule");

    let ctx = MaskingContext {
        conn_id: "sqlite-default".into(),
        table_name: Some("orders".into()),
        row_key: None,
        owner_id: "tab-1".into(),
        action: MaskAction::Grid,
        reveal_token: None,
        export_unmasked_authorized: false,
    };
    let row = OwnedRow {
        columns: vec![
            ColumnMeta {
                name: "coupon_code".into(),
                data_type: "TEXT".into(),
                nullable: true,
                is_primary_key: false,
            },
            ColumnMeta {
                name: "api_token".into(),
                data_type: "TEXT".into(),
                nullable: true,
                is_primary_key: false,
            },
        ],
        cells: vec![
            ValueEnvelopeV2::Text {
                text: "VIP20269988".into(),
            },
            ValueEnvelopeV2::Text {
                text: "sk-live-secret".into(),
            },
        ],
    };

    let masked = masking.apply(&ctx, row.clone()).unwrap();
    assert_eq!(
        masked.cells[0],
        ValueEnvelopeV2::Text {
            text: "VIP****9988".into()
        }
    );
    assert_eq!(
        masked.cells[1],
        ValueEnvelopeV2::Text {
            text: "[MASKED_SECRET]".into()
        }
    );

    // Delete custom rule -> coupon_code unmasked, built-in secret token STILL masked
    delete_pii_rule_with_stores(&meta, &masking, &saved.id).unwrap();
    let after_del = masking.apply(&ctx, row).unwrap();
    assert_eq!(
        after_del.cells[0],
        ValueEnvelopeV2::Text {
            text: "VIP20269988".into()
        }
    );
    assert_eq!(
        after_del.cells[1],
        ValueEnvelopeV2::Text {
            text: "[MASKED_SECRET]".into()
        }
    );
}

#[tokio::test]
async fn p1_activity_monitor_captures_sqlite_telemetry_open_transactions_and_cancels() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("activity.db");
    let meta_db = dir.path().join("meta.db");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);")
            .unwrap();
    }

    let registry = ConnectionRegistry::new();
    register_sqlite(&registry, "act-dev", &db_path, Environment::Dev);

    let capabilities = InMemoryCapabilityStore::new();
    let audit = SqliteAuditStore::open(&meta_db, 30).unwrap();
    let task_mgr = TaskManager::new(db_path.clone(), AclPolicy::default());
    let transfers = TransferTaskRegistry::new();
    let tx_mgr = SqlTransactionManager::new();

    // Open an explicit SQL transaction & register a synthetic running transfer task
    tx_mgr
        .begin(
            "main",
            &registry,
            &capabilities,
            SqlTxBaseRequest {
                conn_id: "act-dev".into(),
                generation: 1,
                owner_id: "sql-tab-1".into(),
                write_capability: None,
            },
        )
        .await
        .expect("begin tx");
    let cancel_flag =
        transfers.register_with_meta("backup-test-1", "backup", Some("act-dev".into()));

    let snap = capture_activity_snapshot_with_stores(
        &registry, &task_mgr, &transfers, &tx_mgr, "act-dev", 1,
    )
    .await
    .expect("capture activity snapshot");

    assert_eq!(snap.engine, EngineKind::Sqlite);
    assert!(snap.engine_metrics.iter().any(|m| m.key == "journal_mode"));
    assert!(snap.engine_metrics.iter().any(|m| m.key == "db_size"));
    assert_eq!(snap.local_transactions.len(), 1);
    assert_eq!(snap.local_transactions[0].owner_id, "sql-tab-1");
    assert_eq!(snap.local_transfer_tasks.len(), 1);
    assert_eq!(snap.local_transfer_tasks[0].task_id, "backup-test-1");

    // Cancel transfer task via Activity Monitor
    let cancel_transfer = cancel_activity_target_with_stores(
        "main",
        &registry,
        &capabilities,
        &audit,
        &task_mgr,
        &transfers,
        &tx_mgr,
        ActivityCancelRequest {
            conn_id: "act-dev".into(),
            generation: 1,
            owner_id: "ops-tab".into(),
            target_kind: ActivityCancelTargetKind::LocalTransferTask,
            target_id: "backup-test-1".into(),
            write_capability: None,
        },
    )
    .await
    .unwrap();
    assert!(cancel_transfer.cancelled);
    assert!(cancel_flag.load(std::sync::atomic::Ordering::SeqCst));

    // Force-rollback explicit transaction via Activity Monitor
    let cancel_tx = cancel_activity_target_with_stores(
        "main",
        &registry,
        &capabilities,
        &audit,
        &task_mgr,
        &transfers,
        &tx_mgr,
        ActivityCancelRequest {
            conn_id: "act-dev".into(),
            generation: 1,
            owner_id: "ops-tab".into(),
            target_kind: ActivityCancelTargetKind::LocalTransaction,
            target_id: "sql-tab-1".into(),
            write_capability: None,
        },
    )
    .await
    .unwrap();
    assert!(cancel_tx.cancelled);
    assert!(!tx_mgr.status("act-dev", 1, "sql-tab-1").active);
}

#[test]
fn p1_audit_compliance_report_export_verifies_aead_and_redacts_secrets() {
    let dir = tempdir().unwrap();
    let meta_db = dir.path().join("meta.db");
    let export_root = dir.path().join("exports");
    std::fs::create_dir_all(export_root.join("audit-reports")).unwrap();

    let audit = SqliteAuditStore::open(&meta_db, 30).unwrap();
    let scoped = ScopedFileRegistry::new();

    // Insert 2 encrypted audit records: one intact, one later tampered
    for (id, payload) in [
        (
            "audit-exp-1",
            br#"{"sql":"UPDATE users SET email='secret@corp.com'","token":"sk-leak-001"}"#
                .as_slice(),
        ),
        (
            "audit-exp-2",
            br#"{"sql":"DELETE FROM orders WHERE id = 9","apiKey":"sk-leak-002"}"#.as_slice(),
        ),
    ] {
        let before = audit.seal_payload(payload).unwrap();
        audit
            .append(AuditRecordInput {
                audit_id: id.into(),
                conn_id: "conn-1".into(),
                generation: 1,
                owner_id_hash: "fnv1a64:1111".into(),
                action: AuditAction::Ddl,
                request_hash: "fnv1a64:2222".into(),
                target: None,
                before: Some(before),
                after: None,
                metadata: serde_json::json!({"email": "meta@corp.com", "op": "compliance_test"}),
                status: AuditStatus::Committed,
            })
            .unwrap();
    }

    // Tamper 1 byte of audit-exp-2 ciphertext
    {
        let raw_conn = rusqlite::Connection::open(&meta_db).unwrap();
        let mut ct: Vec<u8> = raw_conn
            .query_row(
                "SELECT before_ciphertext FROM audit_records WHERE id = 'audit-exp-2'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let last = ct.len() - 1;
        ct[last] ^= 0x55;
        raw_conn
            .execute(
                "UPDATE audit_records SET before_ciphertext = ?1 WHERE id = 'audit-exp-2'",
                rusqlite::params![ct],
            )
            .unwrap();
    }

    // 1. Export JSON compliance report
    let json_handle = scoped
        .register_for_purpose_under(
            &export_root,
            Path::new("audit-reports/report.json"),
            ScopedFilePurpose::ExportDestination,
        )
        .unwrap();
    let json_res = export_audit_report_with_stores(
        &audit,
        &scoped,
        AuditExportRequest {
            filter: AuditListFilter::default(),
            format: AuditExportFormat::Json,
            destination_handle: json_handle.clone(),
            verify_aead: true,
            include_redacted_previews: true,
            max_records: None,
        },
    )
    .expect("JSON audit report export should succeed");

    assert_eq!(json_res.records_exported, 2);
    assert_eq!(json_res.verified_count, 1);
    assert_eq!(json_res.tampered_count, 1);

    let json_text = std::fs::read_to_string(&json_res.destination_path).unwrap();
    assert!(!json_text.contains("secret@corp.com"));
    assert!(!json_text.contains("sk-leak-001"));
    assert!(!json_text.contains("meta@corp.com"));
    assert!(json_text.contains("rivet_aead_audit_compliance_report"));

    // Single-use handle must reject reuse
    let reuse_err = export_audit_report_with_stores(
        &audit,
        &scoped,
        AuditExportRequest {
            filter: AuditListFilter::default(),
            format: AuditExportFormat::Json,
            destination_handle: json_handle,
            verify_aead: true,
            include_redacted_previews: true,
            max_records: None,
        },
    )
    .expect_err("reusing consumed audit export handle must fail");
    assert_eq!(reuse_err.code, ErrorCode::ExportPathDenied);

    // 2. Export CSV compliance report
    let csv_handle = scoped
        .register_for_purpose_under(
            &export_root,
            Path::new("audit-reports/report.csv"),
            ScopedFilePurpose::ExportDestination,
        )
        .unwrap();
    let csv_res = export_audit_report_with_stores(
        &audit,
        &scoped,
        AuditExportRequest {
            filter: AuditListFilter::default(),
            format: AuditExportFormat::Csv,
            destination_handle: csv_handle,
            verify_aead: true,
            include_redacted_previews: true,
            max_records: None,
        },
    )
    .expect("CSV audit report export should succeed");

    assert_eq!(csv_res.records_exported, 2);
    assert_eq!(csv_res.verified_count, 1);
    assert_eq!(csv_res.tampered_count, 1);
    let csv_text = std::fs::read_to_string(&csv_res.destination_path).unwrap();
    assert!(csv_text.contains("VERIFIED"));
    assert!(csv_text.contains("TAMPERED"));
    assert!(!csv_text.contains("secret@corp.com"));
    assert!(!csv_text.contains("sk-leak-001"));
}
