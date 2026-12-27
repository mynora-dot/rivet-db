use rivet_db_lib::api::protocol_v1::{ApiError, ErrorCode};
use rivet_db_lib::drivers::EngineKind;
use rivet_db_lib::storage::meta::{
    Environment, MetaStore, NewConnectionRecord, NewQueryHistoryRecord,
};
use rivet_db_lib::storage::migrations::{
    default_migrations, migrate_meta_db_with, MetaSchemaVersion, MigrationSpec, StorageError,
};
use rivet_db_lib::storage::paths::MetaPaths;
use rusqlite::Connection;
use tempfile::tempdir;

#[test]
fn meta_store_initializes_restarts_enforces_prod_readonly_and_fk_policies() {
    let dir = tempdir().unwrap();
    let paths = MetaPaths::new(dir.path());
    paths.ensure_parent_dir().unwrap();
    let db_path = paths.meta_db_path();

    // 1. Empty DB initialization (v3 schema)
    let store = MetaStore::open(&db_path).expect("open empty meta store");
    assert_eq!(store.schema_version(), MetaSchemaVersion(3));

    // Verify all 8 required tables exist
    {
        let conn = Connection::open(&db_path).unwrap();
        let tables: Vec<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            tables,
            vec![
                "app_settings",
                "audit_records",
                "connections",
                "er_layouts",
                "meta_migrations",
                "pii_rules",
                "query_history",
                "saved_queries",
            ]
        );
    }

    // 2. Repeated startup is idempotent
    drop(store);
    let store = MetaStore::open(&db_path).expect("reopen meta store");
    assert_eq!(store.schema_version(), MetaSchemaVersion(3));

    // 3. Reject plaintext secret or raw URI in meta DB
    let bad_secret = store
        .insert_connection(NewConnectionRecord {
            name: "bad-conn".into(),
            engine: EngineKind::Postgres,
            environment: Environment::Dev,
            group_name: None,
            default_schema: None,
            favorite: false,
            sort_order: 0,
            host: Some("localhost".into()),
            port: Some(5432),
            database_name: "app".into(),
            username: Some("admin".into()),
            credential_ref: Some("raw-plaintext-password".into()),
            tls_config_json: "{}".into(),
            ssh_config_json: "{}".into(),
            proxy_config_json: "{}".into(),
            readonly_default: false,
        })
        .unwrap_err();
    assert!(matches!(bad_secret, StorageError::SecretRejected(_)));

    // 4. PROD connection forces readonly_default = true even if caller passed false
    let prod = store
        .insert_connection(NewConnectionRecord {
            name: "prod-orders".into(),
            engine: EngineKind::Postgres,
            environment: Environment::Prod,
            group_name: Some("Core".into()),
            default_schema: None,
            favorite: false,
            sort_order: 0,
            host: Some("db.prod.internal".into()),
            port: Some(5432),
            database_name: "orders".into(),
            username: Some("readonly_user".into()),
            credential_ref: Some("keyring://db-password/prod-orders".into()),
            tls_config_json: r#"{"mode":"verify-full"}"#.into(),
            ssh_config_json: "{}".into(),
            proxy_config_json: "{}".into(),
            readonly_default: false,
        })
        .expect("insert prod connection");
    assert!(prod.readonly_default);
    assert_eq!(prod.conn_generation, 1);

    let new_gen = store.bump_connection_generation(&prod.id).unwrap();
    assert_eq!(new_gen, 2);

    // 5. FK policies: saved_queries CASCADE on delete; query_history SET NULL on delete
    let _sq = store
        .insert_saved_query(
            Some(&prod.id),
            "Top Orders",
            "SELECT * FROM orders",
            None,
            true,
        )
        .unwrap();
    let _hist = store
        .insert_query_history(NewQueryHistoryRecord {
            connection_id: Some(&prod.id),
            task_id: Some("task-1"),
            generation: 2,
            statement_hash: "fnv1a64:deadbeef",
            sql_redacted: Some("SELECT * FROM orders WHERE id = ?"),
            status: "completed",
            duration_ms: Some(12),
            rows_returned: Some(50),
        })
        .unwrap();

    store.delete_connection(&prod.id).unwrap();
    assert!(store.list_saved_queries(Some(&prod.id)).unwrap().is_empty());
    let history = store.list_query_history(10).unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].connection_id, None);

    // 6. Verify no plaintext password/URI bytes ever hit disk
    let raw_bytes = std::fs::read(&db_path).unwrap();
    let raw_lossy = String::from_utf8_lossy(&raw_bytes);
    assert!(!raw_lossy.contains("raw-plaintext-password"));
}

#[test]
fn migrations_support_upgrade_reject_checksum_corruption_and_rollback_on_failure() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("rivet_meta_mig.db");

    // 1. Initialize v3
    let mut conn = Connection::open(&db_path).unwrap();
    let mut specs = default_migrations();
    let v3_init = migrate_meta_db_with(&mut conn, &specs).unwrap();
    assert_eq!(v3_init, MetaSchemaVersion(3));

    // 2. Failing v4 migration rolls back cleanly (leaves version at 3 and no partial table)
    let mut bad_specs = specs.clone();
    bad_specs.push(MigrationSpec {
        version: 4,
        name: "004_bad_migration",
        sql: "CREATE TABLE partial_table (id INTEGER); THIS IS INVALID SQL;",
        checksum: "",
    });
    let err = migrate_meta_db_with(&mut conn, &bad_specs).unwrap_err();
    assert!(matches!(err, StorageError::Sql(_)));

    let partial_exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='partial_table'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(partial_exists, 0, "failed migration must roll back cleanly");

    let cur_ver: i64 = conn
        .query_row("SELECT MAX(version) FROM meta_migrations", [], |r| r.get(0))
        .unwrap();
    assert_eq!(cur_ver, 3);

    // 3. Valid v4 upgrade succeeds
    specs.push(MigrationSpec {
        version: 4,
        name: "004_add_tags",
        sql: "CREATE TABLE connection_tags (connection_id TEXT NOT NULL, tag TEXT NOT NULL);",
        checksum: "",
    });
    let v4 = migrate_meta_db_with(&mut conn, &specs).unwrap();
    assert_eq!(v4, MetaSchemaVersion(4));

    // 4. Corrupt checksum in meta_migrations -> blocked with MIGRATION_INVALID
    conn.execute(
        "UPDATE meta_migrations SET checksum = 'fnv1a64:0000000000000000' WHERE version = 1",
        [],
    )
    .unwrap();
    let err = migrate_meta_db_with(&mut conn, &specs).unwrap_err();
    assert!(matches!(
        err,
        StorageError::ChecksumMismatch { version: 1, .. }
    ));
    assert_eq!(ApiError::from(err).code, ErrorCode::MigrationInvalid);
}
