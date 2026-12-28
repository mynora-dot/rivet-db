use rivet_db_lib::api::protocol_v1::{ErrorCode, ValueEnvelopeV2};
use rivet_db_lib::api::transfer::{ExportFormat, ExportMaskMode, ExportRequest};
use rivet_db_lib::commands::query::{
    analyze_sql_with_registry, execute_sql_write_with_mode, SqlAnalyzeRequest,
    SqlExecuteWriteRequest, SqlWriteMode,
};
use rivet_db_lib::commands::transaction::{
    SavepointAction, SqlTransactionManager, SqlTxBaseRequest, SqlTxExecRequest,
    SqlTxRollbackRequest, SqlTxSavepointRequest,
};
use rivet_db_lib::commands::transfer::stream_sqlite_export_to_atomic_file;
use rivet_db_lib::commands::workspace::{
    record_query_history_with_meta, QueryHistoryRecordRequest,
};
use rivet_db_lib::drivers::lease::ConnectionRegistry;
use rivet_db_lib::drivers::sqlite::SqliteDriver;
use rivet_db_lib::drivers::{DriverConnectionConfig, EngineDriver, EngineKind};
use rivet_db_lib::security::audit::{AuditStatus, InMemoryAuditSink};
use rivet_db_lib::security::capability::{
    CapabilityScope, CapabilityStore, InMemoryCapabilityStore, ReauthToken, UnlockRequest,
};
use rivet_db_lib::security::masking::DefaultMaskingPolicy;
use rivet_db_lib::security::sql_guard::{QualifiedName, SqlDiagnosticSeverity, StatementKind};
use rivet_db_lib::sqlite::ensure_sample_ecommerce_tables;
use rivet_db_lib::storage::audit_store::SqliteAuditStore;
use rivet_db_lib::storage::meta::{Environment, MetaStore};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;
use tempfile::tempdir;

#[tokio::test]
async fn p0c_sql_analyze_splits_readonly_multi_statement_and_flags_write_and_syntax_errors() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("p0c_analyze.db");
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

    // 1. Multi-statement pure read-only script -> allowed for multi-result tab execution
    let multi_ro = analyze_sql_with_registry(
        &registry,
        &SqlAnalyzeRequest {
            conn_id: lease.conn_id.clone(),
            generation: lease.generation.0,
            sql:
                "SELECT id, username FROM users LIMIT 2;\nSELECT id, order_no FROM orders LIMIT 3;"
                    .into(),
        },
    )
    .unwrap();
    assert_eq!(multi_ro.statements.len(), 2);
    assert!(multi_ro.all_read_only);
    assert!(multi_ro.can_execute_multi_readonly);
    assert!(multi_ro.diagnostics.is_empty());
    assert_eq!(multi_ro.statements[0].start_line, 1);
    assert_eq!(multi_ro.statements[1].start_line, 2);

    // 2. Mixed read + write multi-statement -> multi-readonly strictly disabled + MULTI_STATEMENT_BLOCKED diagnostic
    let mixed = analyze_sql_with_registry(
        &registry,
        &SqlAnalyzeRequest {
            conn_id: lease.conn_id.clone(),
            generation: lease.generation.0,
            sql: "SELECT 1;\nDELETE FROM orders;".into(),
        },
    )
    .unwrap();
    assert!(!mixed.all_read_only);
    assert!(!mixed.can_execute_multi_readonly);
    assert!(mixed.requires_confirmation);
    assert!(
        mixed
            .diagnostics
            .iter()
            .any(|d| d.code == "MULTI_STATEMENT_BLOCKED"
                && d.severity == SqlDiagnosticSeverity::Error)
    );
    assert!(mixed
        .diagnostics
        .iter()
        .any(|d| d.code == "DANGEROUS_SQL_CONFIRMATION_REQUIRED"));

    // 3. Unterminated string literal -> exact line/col SQL_PARSE_FAILED diagnostic
    let bad = analyze_sql_with_registry(
        &registry,
        &SqlAnalyzeRequest {
            conn_id: lease.conn_id.clone(),
            generation: lease.generation.0,
            sql: "SELECT 'unterminated\nFROM users".into(),
        },
    )
    .unwrap();
    assert!(!bad.can_execute_multi_readonly);
    assert_eq!(bad.diagnostics.len(), 1);
    assert_eq!(bad.diagnostics[0].code, "SQL_PARSE_FAILED");
    assert_eq!(bad.diagnostics[0].line, 1);
}

#[tokio::test]
async fn console_dml_script_checks_the_entire_selection_and_audits_one_transaction() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("writes.db");
    let conn = rusqlite::Connection::open(&db).unwrap();
    conn.execute("CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT)", [])
        .unwrap();
    let registry = ConnectionRegistry::new();
    for (id, read_only) in [("dev", false), ("prod", true)] {
        let driver = SqliteDriver::new();
        driver.register_local_path(id, db.clone());
        registry
            .register(
                DriverConnectionConfig {
                    conn_id: id.into(),
                    engine: EngineKind::Sqlite,
                    database: db.to_string_lossy().into_owned(),
                    read_only,
                    ..Default::default()
                },
                Arc::new(EngineDriver::Sqlite(driver)),
            )
            .unwrap();
    }
    let caps = InMemoryCapabilityStore::new();
    let audit = InMemoryAuditSink::new();
    let run = |id: &str, sql: &str, mode| {
        execute_sql_write_with_mode(
            "main",
            &registry,
            &caps,
            &audit,
            SqlExecuteWriteRequest {
                conn_id: id.into(),
                generation: 1,
                owner_id: "tab".into(),
                sql: sql.into(),
                write_capability: None,
                confirmed_target_name: None,
            },
            mode,
        )
    };

    let good = "INSERT INTO items VALUES (1, 'a;b'), (2, 'c'); -- ignore ;\n\
                UPDATE items SET label = label || '!' WHERE id = 1;\n\
                DELETE FROM items WHERE id = 2;";
    let single = run("dev", good, SqlWriteMode::Single).await.unwrap_err();
    assert_eq!(single.code, ErrorCode::MultiStatementBlocked);
    let locked = run("prod", good, SqlWriteMode::Script).await.unwrap_err();
    assert_eq!(locked.code, ErrorCode::Forbidden);
    for tail in [
        "DROP TABLE items",
        "DELETE FROM items",
        "UPDATE items SET label='x'",
        "REPLACE INTO items VALUES (1, 'x')",
        "SELECT 1",
        "COMMIT",
        "CALL p()",
        "UNKNOWN; INSERT INTO items VALUES (4, 'more')",
        "INSERT INTO items VALUES (4, 'unterminated)",
    ] {
        let sql = format!("INSERT INTO items VALUES (1, 'first'); {tail}");
        let err = run("dev", &sql, SqlWriteMode::Script).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::MultiStatementBlocked, "{tail}");
    }
    assert!(audit.records().is_empty());
    let committed = run("dev", good, SqlWriteMode::Script).await.unwrap();
    assert_eq!(committed.statement_kind, StatementKind::Script);
    assert_eq!(committed.rows_affected, 4);
    assert_eq!(committed.statements.len(), 3);
    assert_eq!(committed.statements[0].status, "ok");
    let bad = "INSERT INTO items VALUES (2, 'must roll back');\n\
               -- duplicate key\nINSERT INTO items VALUES (1, 'duplicate');\n\
               DELETE FROM items WHERE id = 1;";
    let err = run("dev", bad, SqlWriteMode::Script).await.unwrap_err();
    assert!(err.message.contains("第 2 条语句（脚本第 3 行）"));
    let details = err
        .details
        .expect("structured error details for Navicat summary");
    assert_eq!(details["rolledBack"], true);
    assert_eq!(details["failedStatementIndex"], 2);
    assert_eq!(details["failedLine"], 3);
    assert!(details["navicatMessage"]
        .as_str()
        .unwrap_or("")
        .contains("UNIQUE"));
    assert_eq!(details["statements"].as_array().map(|a| a.len()), Some(2));
    let labels: String = conn
        .query_row("SELECT group_concat(label) FROM items", [], |r| r.get(0))
        .unwrap();
    assert_eq!(labels, "a;b!");
    let records = audit.records();
    assert_eq!(records.len(), 2);
    assert_eq!(records[0].status, AuditStatus::Committed);
    assert_eq!(records[1].status, AuditStatus::Failed);
}

#[tokio::test]
async fn p0c_explicit_transaction_savepoint_rollback_prod_guard_and_revoke_cleanup() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("p0c_tx.db");
    let meta_path = dir.path().join("rivet_meta.db");
    ensure_sample_ecommerce_tables(&db_path).unwrap();

    let registry = Arc::new(ConnectionRegistry::new());
    let capabilities = InMemoryCapabilityStore::new();
    let masking = DefaultMaskingPolicy::new();
    let audit = Arc::new(SqliteAuditStore::open(&meta_path, 30).unwrap());
    let tx_mgr = Arc::new(SqlTransactionManager::new());

    // Wire cascading revocation just like desktop lib.rs
    {
        let tx_ref = Arc::clone(&tx_mgr);
        registry.on_revoke(Arc::new(move |conn_id, gen, _| {
            tx_ref.rollback_connection(conn_id, Some(gen.0));
        }));
    }

    // Register DEV writable SQLite connection
    let dev_drv = SqliteDriver::new();
    dev_drv.register_local_path("sq-dev", db_path.clone());
    let dev_lease = registry
        .register_with_environment(
            DriverConnectionConfig {
                conn_id: "sq-dev".into(),
                engine: EngineKind::Sqlite,
                database: db_path.to_string_lossy().into_owned(),
                read_only: false,
                ..Default::default()
            },
            Environment::Dev,
            Arc::new(EngineDriver::Sqlite(dev_drv)),
        )
        .unwrap();

    // Register PROD read-only SQLite connection
    let prod_drv = SqliteDriver::new();
    prod_drv.register_local_path("sq-prod", db_path.clone());
    let prod_lease = registry
        .register_with_environment(
            DriverConnectionConfig {
                conn_id: "sq-prod".into(),
                engine: EngineKind::Sqlite,
                database: db_path.to_string_lossy().into_owned(),
                read_only: true,
                ..Default::default()
            },
            Environment::Prod,
            Arc::new(EngineDriver::Sqlite(prod_drv)),
        )
        .unwrap();

    // 1. PROD read-only connection blocks BEGIN without WriteCapability
    let prod_err = tx_mgr
        .begin(
            "main",
            &registry,
            &capabilities,
            SqlTxBaseRequest {
                conn_id: prod_lease.conn_id.clone(),
                generation: prod_lease.generation.0,
                owner_id: "tab-prod".into(),
                write_capability: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(prod_err.code, ErrorCode::Forbidden);

    // 2. DEV explicit transaction: BEGIN -> INSERT -> SAVEPOINT -> UPDATE -> ROLLBACK TO SAVEPOINT -> SELECT -> COMMIT
    let st = tx_mgr
        .begin(
            "main",
            &registry,
            &capabilities,
            SqlTxBaseRequest {
                conn_id: dev_lease.conn_id.clone(),
                generation: dev_lease.generation.0,
                owner_id: "tab-dev".into(),
                write_capability: None,
            },
        )
        .await
        .unwrap();
    assert!(st.active);

    let ins = tx_mgr
        .exec_in_tx(
            "main",
            &registry,
            &capabilities,
            &masking,
            audit.clone(),
            SqlTxExecRequest {
                conn_id: dev_lease.conn_id.clone(),
                generation: dev_lease.generation.0,
                owner_id: "tab-dev".into(),
                sql: "INSERT INTO users (id, username, email, phone, tier, balance, active, created_at) VALUES (901, 'tx_user', 'tx.secret@acme.dev', '13900001111', 'PRO', '500.00', 1, '2026-12-26 10:00:00')".into(),
                write_capability: None,
                confirmed_target_name: None,
                row_limit: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(ins.statement_kind, StatementKind::Insert);
    assert_eq!(ins.rows_affected, 1);
    let status = |id: &str| audit.record_status(id).unwrap().unwrap();
    let insert_id = ins.audit_id.unwrap();
    assert_eq!(status(&insert_id), "pending");

    // Create savepoint sp1
    let sp_st = tx_mgr
        .savepoint(
            &registry,
            SqlTxSavepointRequest {
                conn_id: dev_lease.conn_id.clone(),
                generation: dev_lease.generation.0,
                owner_id: "tab-dev".into(),
                name: "sp1".into(),
                action: SavepointAction::Create,
            },
        )
        .await
        .unwrap();
    assert_eq!(sp_st.savepoints, vec!["sp1"]);

    // Update inside savepoint, then roll back to sp1
    let changed = tx_mgr
        .exec_in_tx(
            "main",
            &registry,
            &capabilities,
            &masking,
            audit.clone(),
            SqlTxExecRequest {
                conn_id: dev_lease.conn_id.clone(),
                generation: dev_lease.generation.0,
                owner_id: "tab-dev".into(),
                sql: "UPDATE users SET tier = 'VIP' WHERE id = 901".into(),
                write_capability: None,
                confirmed_target_name: None,
                row_limit: None,
            },
        )
        .await
        .unwrap();

    let rb_sp = tx_mgr
        .rollback(SqlTxRollbackRequest {
            conn_id: dev_lease.conn_id.clone(),
            generation: dev_lease.generation.0,
            owner_id: "tab-dev".into(),
            savepoint: Some("sp1".into()),
        })
        .await
        .unwrap();
    assert!(rb_sp.active);
    let changed_id = changed.audit_id.unwrap();
    assert_eq!(status(&changed_id), "compensated");

    // SELECT inside open transaction sees uncommitted row with PII masked and tier restored to PRO!
    let sel = tx_mgr
        .exec_in_tx(
            "main",
            &registry,
            &capabilities,
            &masking,
            audit.clone(),
            SqlTxExecRequest {
                conn_id: dev_lease.conn_id.clone(),
                generation: dev_lease.generation.0,
                owner_id: "tab-dev".into(),
                sql: "SELECT id, tier, email FROM users WHERE id = 901".into(),
                write_capability: None,
                confirmed_target_name: None,
                row_limit: Some(50),
            },
        )
        .await
        .unwrap();
    assert_eq!(sel.rows.len(), 1);
    assert_eq!(sel.rows[0][1], ValueEnvelopeV2::Text { text: "PRO".into() });
    if let ValueEnvelopeV2::Text { text } = &sel.rows[0][2] {
        assert_ne!(
            text, "tx.secret@acme.dev",
            "in-tx SELECT must still enforce MaskingPolicy"
        );
    } else {
        panic!("expected masked text email");
    }

    // Commit and verify row persisted
    let committed = tx_mgr
        .commit(
            &registry,
            SqlTxBaseRequest {
                conn_id: dev_lease.conn_id.clone(),
                generation: dev_lease.generation.0,
                owner_id: "tab-dev".into(),
                write_capability: None,
            },
        )
        .await
        .unwrap();
    assert!(!committed.active);
    assert_eq!(status(&changed_id), "compensated");
    assert_eq!(status(&insert_id), "committed");

    // 3. Cascading revocation auto-rolls back an open uncommitted transaction
    let _ = tx_mgr
        .begin(
            "main",
            &registry,
            &capabilities,
            SqlTxBaseRequest {
                conn_id: dev_lease.conn_id.clone(),
                generation: dev_lease.generation.0,
                owner_id: "tab-dev".into(),
                write_capability: None,
            },
        )
        .await
        .unwrap();
    let revoked = tx_mgr
        .exec_in_tx(
            "main",
            &registry,
            &capabilities,
            &masking,
            audit.clone(),
            SqlTxExecRequest {
                conn_id: dev_lease.conn_id.clone(),
                generation: dev_lease.generation.0,
                owner_id: "tab-dev".into(),
                sql: "INSERT INTO users (id, username, email, phone, tier, balance, active, created_at) VALUES (902, 'ghost', 'g@x.dev', NULL, 'STANDARD', '0', 1, '2026-12-26 10:05:00')".into(),
                write_capability: None,
                confirmed_target_name: None,
                row_limit: None,
            },
        )
        .await
        .unwrap();

    // Closing the connection revokes generation and triggers auto-rollback
    registry.close(&dev_lease.conn_id).unwrap();
    assert_eq!(status(&revoked.audit_id.unwrap()), "compensated");
    assert!(
        !tx_mgr
            .status(&dev_lease.conn_id, dev_lease.generation.0, "tab-dev")
            .active
    );
    let check_conn = rusqlite::Connection::open(&db_path).unwrap();
    let row_901: i64 = check_conn
        .query_row("SELECT COUNT(*) FROM users WHERE id = 901", [], |r| {
            r.get(0)
        })
        .unwrap();
    let row_902: i64 = check_conn
        .query_row("SELECT COUNT(*) FROM users WHERE id = 902", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(row_901, 1, "committed row 901 must persist");
    assert_eq!(
        row_902, 0,
        "revoked connection must auto-rollback uncommitted row 902"
    );

    // 4. PROD unlock grants WriteCapability so BEGIN succeeds cleanly
    let cap = capabilities
        .issue(UnlockRequest {
            conn_id: prod_lease.conn_id.clone(),
            generation: prod_lease.generation,
            owner_id: "tab-prod".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                sql_write: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(60),
            reason: "p0c prod tx verification".into(),
            ticket: "CHG-P0C-1".into(),
            reauth_token: ReauthToken::new("ok"),
        })
        .unwrap();
    let prod_tx = tx_mgr
        .begin(
            "main",
            &registry,
            &capabilities,
            SqlTxBaseRequest {
                conn_id: prod_lease.conn_id.clone(),
                generation: prod_lease.generation.0,
                owner_id: "tab-prod".into(),
                write_capability: Some(cap.token_id),
            },
        )
        .await
        .unwrap();
    assert!(prod_tx.active);
    let _ = tx_mgr
        .rollback(SqlTxRollbackRequest {
            conn_id: prod_lease.conn_id,
            generation: prod_lease.generation.0,
            owner_id: "tab-prod".into(),
            savepoint: None,
        })
        .await
        .unwrap();
}

#[test]
fn p0c_direct_sql_query_export_enforces_guard_masking_and_persisted_history_redaction() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("p0c_export.db");
    let export_dir = dir.path().join("exports");
    std::fs::create_dir_all(&export_dir).unwrap();
    ensure_sample_ecommerce_tables(&db_path).unwrap();

    let cap_store = InMemoryCapabilityStore::new();
    let masking = DefaultMaskingPolicy::new();

    // 1. Write SQL in ExportRequest.sql is strictly blocked by DefaultSqlGuard
    let bad_export = stream_sqlite_export_to_atomic_file(
        "main",
        &db_path,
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
                name: "query_result".into(),
            },
            sql: Some("DELETE FROM orders WHERE id = 1".into()),
            destination_handle: "blocked.csv".into(),
            format: ExportFormat::Csv,
            mask_mode: ExportMaskMode::Masked,
            write_capability: None,
            include_utf8_bom: false,
            csv_null_token: "\\N".into(),
        },
        &AtomicBool::new(false),
    )
    .unwrap_err();
    assert_eq!(bad_export.code, ErrorCode::SqlWriteBlocked);

    // 2. Arbitrary JOIN query export succeeds, preserves 19-digit snowflake_id, and masks PII email
    let ok_export = stream_sqlite_export_to_atomic_file(
        "main",
        &db_path,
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
                name: "query_result".into(),
            },
            sql: Some(
                "SELECT o.snowflake_id, u.email, o.total_amount FROM orders o JOIN users u ON u.id = o.user_id ORDER BY o.id ASC LIMIT 2"
                    .into(),
            ),
            destination_handle: "vip_orders.csv".into(),
            format: ExportFormat::Csv,
            mask_mode: ExportMaskMode::Masked,
            write_capability: None,
            include_utf8_bom: true,
            csv_null_token: "\\N".into(),
        },
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(ok_export.rows_written, 2);
    let csv = std::fs::read_to_string(export_dir.join("vip_orders.csv")).unwrap();
    assert!(
        csv.contains("1871549203847192576"),
        "19-digit snowflake_id must stay exact"
    );
    assert!(
        !csv.contains("lin.chen@acme.dev"),
        "PII email must be masked in query export"
    );

    // 3. Persisted query history re-redacts raw literals in Rust before storing in rivet_meta.db
    let meta = MetaStore::open(dir.path().join("meta.db")).unwrap();
    let rec = record_query_history_with_meta(
        &meta,
        &QueryHistoryRecordRequest {
            conn_id: None,
            task_id: Some("task-1".into()),
            generation: 1,
            engine: Some(EngineKind::Sqlite),
            sql: "SELECT * FROM users WHERE email = 'secret.ceo@acme.dev' AND balance > 99999.50"
                .into(),
            status: "completed".into(),
            duration_ms: Some(12),
            rows_returned: Some(1),
        },
    )
    .unwrap();
    assert!(!rec.sql_redacted.contains("secret.ceo@acme.dev"));
    assert!(!rec.sql_redacted.contains("99999.50"));
    assert!(rec.sql_redacted.contains("'?'"));
    let listed = meta.list_query_history_for_conn(None, 10).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].statement_hash, rec.statement_hash);
}
