use rivet_db_lib::api::protocol_v1::{ErrorCode, ValueEnvelopeV2};
use rivet_db_lib::commands::grid::{
    fk_peek_with_stores, read_blob_with_stores, table_count_with_registry, FkPeekRequest,
    ReadBlobRequest, TableCountRequest,
};
use rivet_db_lib::commands::mutation::KeyValue;
use rivet_db_lib::drivers::lease::ConnectionRegistry;
use rivet_db_lib::drivers::sqlite::SqliteDriver;
use rivet_db_lib::drivers::{DriverConnectionConfig, EngineDriver, EngineKind};
use rivet_db_lib::security::masking::DefaultMaskingPolicy;
use rivet_db_lib::security::sql_guard::QualifiedName;
use rivet_db_lib::sqlite::ensure_sample_ecommerce_tables;
use rivet_db_lib::storage::meta::Environment;
use rusqlite::Connection;
use std::sync::Arc;
use tempfile::tempdir;

#[tokio::test]
async fn p0d_fk_peek_enforces_foreign_key_masking_policy_and_generation() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("p0d_fk.db");
    ensure_sample_ecommerce_tables(&db_path).unwrap();

    let registry = ConnectionRegistry::new();
    let masking = DefaultMaskingPolicy::new();
    let drv = SqliteDriver::new();
    drv.register_local_path("sq-fk", db_path.clone());
    let lease = registry
        .register_with_environment(
            DriverConnectionConfig {
                conn_id: "sq-fk".into(),
                engine: EngineKind::Sqlite,
                database: db_path.to_string_lossy().into_owned(),
                read_only: true,
                ..Default::default()
            },
            Environment::Prod,
            Arc::new(EngineDriver::Sqlite(drv)),
        )
        .unwrap();

    // Peek orders.user_id = 101 -> users.id = 101 (must mask PII email & phone under MaskAction::ForeignKeyPeek!)
    let peek = fk_peek_with_stores(
        &registry,
        &masking,
        FkPeekRequest {
            conn_id: lease.conn_id.clone(),
            generation: lease.generation.0,
            owner_id: "tab-orders".into(),
            target_schema: Some("main".into()),
            target_table: "users".into(),
            target_column: "id".into(),
            lookup_value: ValueEnvelopeV2::Int64 {
                text: "101".into(),
                signed: true,
            },
            limit: Some(5),
        },
    )
    .await
    .unwrap();
    assert_eq!(peek.total_matched, 1);
    let email_idx = peek.columns.iter().position(|c| c.name == "email").unwrap();
    let phone_idx = peek.columns.iter().position(|c| c.name == "phone").unwrap();
    if let ValueEnvelopeV2::Text { text } = &peek.rows[0][email_idx] {
        assert_ne!(text, "lin.chen@acme.dev", "FK Peek must mask email PII");
        assert!(
            text.contains("***"),
            "masked email should contain ***: {text}"
        );
    } else {
        panic!("expected text email cell");
    }
    if let ValueEnvelopeV2::Text { text } = &peek.rows[0][phone_idx] {
        assert_ne!(text, "13800138001", "FK Peek must mask phone PII");
    } else {
        panic!("expected text phone cell");
    }

    // Stale generation MUST fail closed
    let stale = fk_peek_with_stores(
        &registry,
        &masking,
        FkPeekRequest {
            conn_id: lease.conn_id,
            generation: 99,
            owner_id: "tab-orders".into(),
            target_schema: None,
            target_table: "users".into(),
            target_column: "id".into(),
            lookup_value: ValueEnvelopeV2::Int64 {
                text: "101".into(),
                signed: true,
            },
            limit: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(stale.code, ErrorCode::StaleGeneration);
}

#[tokio::test]
async fn p0d_blob_on_demand_read_detects_mime_and_blocks_secret_columns() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("p0d_blob.db");
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE attachments (
                id INTEGER PRIMARY KEY,
                payload BLOB,
                api_secret BLOB
            );",
        )
        .unwrap();
        let png_bytes: Vec<u8> = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01];
        conn.execute(
            "INSERT INTO attachments (id, payload, api_secret) VALUES (1, ?1, ?2)",
            rusqlite::params![png_bytes, b"super-secret-key".to_vec()],
        )
        .unwrap();
    }

    let registry = ConnectionRegistry::new();
    let masking = DefaultMaskingPolicy::new();
    let drv = SqliteDriver::new();
    drv.register_local_path("sq-blob", db_path.clone());
    let lease = registry
        .register_with_environment(
            DriverConnectionConfig {
                conn_id: "sq-blob".into(),
                engine: EngineKind::Sqlite,
                database: db_path.to_string_lossy().into_owned(),
                read_only: true,
                ..Default::default()
            },
            Environment::Dev,
            Arc::new(EngineDriver::Sqlite(drv)),
        )
        .unwrap();

    // 1. Normal BLOB cell loads full hex + detects image/png MIME hint
    let blob = read_blob_with_stores(
        &registry,
        &masking,
        ReadBlobRequest {
            conn_id: lease.conn_id.clone(),
            generation: lease.generation.0,
            owner_id: "tab-att".into(),
            table: QualifiedName {
                schema: Some("main".into()),
                name: "attachments".into(),
            },
            primary_key: vec![KeyValue {
                column: "id".into(),
                value: ValueEnvelopeV2::Int64 {
                    text: "1".into(),
                    signed: true,
                },
            }],
            column: "payload".into(),
            max_bytes: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(blob.byte_len, 10);
    assert!(!blob.truncated);
    assert_eq!(blob.mime_hint.as_deref(), Some("image/png"));
    assert_eq!(blob.hex, "89504e470d0a1a0a0001");

    // 2. Secret-classified BLOB column is blocked by MaskingPolicy
    let denied = read_blob_with_stores(
        &registry,
        &masking,
        ReadBlobRequest {
            conn_id: lease.conn_id,
            generation: lease.generation.0,
            owner_id: "tab-att".into(),
            table: QualifiedName {
                schema: None,
                name: "attachments".into(),
            },
            primary_key: vec![KeyValue {
                column: "id".into(),
                value: ValueEnvelopeV2::Int64 {
                    text: "1".into(),
                    signed: true,
                },
            }],
            column: "api_secret".into(),
            max_bytes: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(denied.code, ErrorCode::PiiRevealDenied);
}

#[tokio::test]
async fn p0d_exact_table_count_supports_filtered_where_and_blocks_sql_injection() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("p0d_count.db");
    ensure_sample_ecommerce_tables(&db_path).unwrap();

    let registry = ConnectionRegistry::new();
    let drv = SqliteDriver::new();
    drv.register_local_path("sq-cnt", db_path.clone());
    let lease = registry
        .register_with_environment(
            DriverConnectionConfig {
                conn_id: "sq-cnt".into(),
                engine: EngineKind::Sqlite,
                database: db_path.to_string_lossy().into_owned(),
                read_only: true,
                ..Default::default()
            },
            Environment::Dev,
            Arc::new(EngineDriver::Sqlite(drv)),
        )
        .unwrap();

    let total = table_count_with_registry(
        &registry,
        TableCountRequest {
            conn_id: lease.conn_id.clone(),
            generation: lease.generation.0,
            table: QualifiedName {
                schema: Some("main".into()),
                name: "orders".into(),
            },
            where_sql: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(total.exact_count, 6);

    let paid = table_count_with_registry(
        &registry,
        TableCountRequest {
            conn_id: lease.conn_id.clone(),
            generation: lease.generation.0,
            table: QualifiedName {
                schema: None,
                name: "orders".into(),
            },
            where_sql: Some("\"status\" = 'PAID' OR \"status\" = 'SETTLED'".into()),
        },
    )
    .await
    .unwrap();
    assert_eq!(paid.exact_count, 3);

    // Multi-statement SQL injection inside where_sql MUST be blocked by DefaultSqlGuard
    let injected = table_count_with_registry(
        &registry,
        TableCountRequest {
            conn_id: lease.conn_id,
            generation: lease.generation.0,
            table: QualifiedName {
                schema: None,
                name: "orders".into(),
            },
            where_sql: Some("1=1); DROP TABLE orders; --".into()),
        },
    )
    .await
    .unwrap_err();
    assert!(matches!(
        injected.code,
        ErrorCode::MultiStatementBlocked | ErrorCode::SqlParseFailed | ErrorCode::SqlWriteBlocked
    ));
}
