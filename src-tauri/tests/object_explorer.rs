use rivet_db_lib::api::protocol_v1::ErrorCode;
use rivet_db_lib::commands::query::{execute_sql_write_with_stores, SqlExecuteWriteRequest};
use rivet_db_lib::commands::schema::{
    get_schema_object_detail_with_registry, list_schema_objects_with_registry,
    SchemaListObjectsRequest, SchemaObjectDetailRequest,
};
use rivet_db_lib::drivers::lease::ConnectionRegistry;
use rivet_db_lib::drivers::sqlite::SqliteDriver;
use rivet_db_lib::drivers::{
    ConnectionGeneration, ConnectionLease, DriverConnectionConfig, EngineDriver, EngineKind,
    SchemaObjectKind,
};
use rivet_db_lib::schema::diff::{diff_schema_snapshots, SchemaDiffMode};
use rivet_db_lib::security::capability::{
    CapabilityScope, CapabilityStore, InMemoryCapabilityStore, ReauthToken, UnlockRequest,
};
use rivet_db_lib::sqlite::ensure_sample_ecommerce_tables;
use rivet_db_lib::storage::audit_store::SqliteAuditStore;
use rivet_db_lib::storage::meta::{Environment, MetaStore, NewConnectionRecord};
use std::sync::Arc;
use std::time::Duration;
use tempfile::tempdir;

#[tokio::test]
async fn p0b_sqlite_object_explorer_lazy_list_single_refresh_diff_and_guarded_drop() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("explorer_p0b.db");
    let meta_path = dir.path().join("rivet_meta.db");
    ensure_sample_ecommerce_tables(&db_path).expect("seed ecommerce sample objects");

    let meta = MetaStore::open(&meta_path).unwrap();
    meta.ensure_connection_with_id(
        "sq-exp",
        NewConnectionRecord {
            name: "Explorer Test".into(),
            engine: EngineKind::Sqlite,
            environment: Environment::Prod,
            group_name: None,
            default_schema: Some("main".into()),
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
            readonly_default: true,
        },
    )
    .unwrap();

    let registry = ConnectionRegistry::new();
    let drv = SqliteDriver::new();
    drv.register_local_path("sq-exp", db_path.clone());
    let driver = Arc::new(EngineDriver::Sqlite(drv));
    registry
        .register_with_environment(
            DriverConnectionConfig {
                conn_id: "sq-exp".into(),
                engine: EngineKind::Sqlite,
                database: db_path.to_string_lossy().into_owned(),
                default_schema: Some("main".into()),
                read_only: true,
                ..Default::default()
            },
            Environment::Prod,
            Arc::clone(&driver),
        )
        .unwrap();

    let lease = ConnectionLease {
        conn_id: "sq-exp".into(),
        generation: ConnectionGeneration(1),
    };

    // 1. Unified SchemaSnapshot includes tables, views, indexes, and triggers
    let snap = driver
        .as_driver()
        .schema_snapshot(lease.clone())
        .await
        .unwrap();
    assert_eq!(snap.schemas, vec!["main"]);
    assert!(snap.tables.iter().any(|t| t.name == "orders"));
    assert!(snap.views.iter().any(|v| v.name == "v_vip_orders"));
    assert!(snap
        .indexes
        .iter()
        .any(|i| i.name == "idx_orders_user_status" && i.table_name == "orders"));
    assert!(snap
        .indexes
        .iter()
        .any(|i| i.name == "idx_products_sku" && i.unique));
    assert!(snap
        .triggers
        .iter()
        .any(|tr| tr.name == "trg_orders_bump_version" && tr.table_name == "orders"));
    let snap_again = driver.as_driver().schema_snapshot(lease).await.unwrap();
    assert_eq!(snap.schema_hash, snap_again.schema_hash);

    // 2. On-demand list_objects strictly returns requested category only
    let only_views = list_schema_objects_with_registry(
        &registry,
        SchemaListObjectsRequest {
            conn_id: "sq-exp".into(),
            generation: 1,
            schema: Some("main".into()),
            kind: SchemaObjectKind::View,
        },
    )
    .await
    .unwrap();
    assert_eq!(only_views.views.len(), 1);
    assert!(only_views.tables.is_empty());
    assert!(only_views.indexes.is_empty());
    assert!(only_views.triggers.is_empty());

    // 3. Single-object detail refresh returns real native CREATE DDL
    let view_detail = get_schema_object_detail_with_registry(
        &registry,
        SchemaObjectDetailRequest {
            conn_id: "sq-exp".into(),
            generation: 1,
            schema: Some("main".into()),
            kind: SchemaObjectKind::View,
            name: "v_vip_orders".into(),
            table_name: None,
        },
    )
    .await
    .unwrap();
    assert!(view_detail
        .ddl_sql
        .to_ascii_uppercase()
        .contains("CREATE VIEW"));
    assert!(view_detail.view.is_some());

    let tr_detail = get_schema_object_detail_with_registry(
        &registry,
        SchemaObjectDetailRequest {
            conn_id: "sq-exp".into(),
            generation: 1,
            schema: Some("main".into()),
            kind: SchemaObjectKind::Trigger,
            name: "trg_orders_bump_version".into(),
            table_name: Some("orders".into()),
        },
    )
    .await
    .unwrap();
    assert!(tr_detail
        .ddl_sql
        .to_ascii_uppercase()
        .contains("CREATE TRIGGER"));

    // Stale generation MUST be rejected
    let stale_err = get_schema_object_detail_with_registry(
        &registry,
        SchemaObjectDetailRequest {
            conn_id: "sq-exp".into(),
            generation: 99,
            schema: Some("main".into()),
            kind: SchemaObjectKind::View,
            name: "v_vip_orders".into(),
            table_name: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(stale_err.code, ErrorCode::StaleGeneration);

    // 4. Schema Diff shares the unified object model (detects removed view & index)
    let mut target_snap = snap.clone();
    target_snap.views.clear();
    target_snap.indexes.retain(|i| i.name != "idx_products_sku");
    let same_diff =
        diff_schema_snapshots(EngineKind::Sqlite, EngineKind::Sqlite, &snap, &target_snap).unwrap();
    assert_eq!(same_diff.mode, SchemaDiffMode::ExecutableSameEngine);
    assert!(same_diff.summary.added_objects >= 2);
    assert!(same_diff
        .object_diffs
        .iter()
        .any(|d| d.kind == SchemaObjectKind::View && d.name == "v_vip_orders"));

    let cross_diff = diff_schema_snapshots(
        EngineKind::Sqlite,
        EngineKind::Postgres,
        &snap,
        &target_snap,
    )
    .unwrap();
    assert_eq!(cross_diff.mode, SchemaDiffMode::ReportOnlyCrossEngine);
    assert!(!cross_diff.executable);
    assert!(cross_diff.statements.is_empty());

    // 5. Dropping view on PROD requires exact name confirmation + DDL WriteCapability + AEAD audit
    let caps = InMemoryCapabilityStore::new();
    let audit = SqliteAuditStore::open(&meta_path, 30).unwrap();

    let no_confirm = execute_sql_write_with_stores(
        "main",
        &registry,
        &caps,
        &audit,
        SqlExecuteWriteRequest {
            conn_id: "sq-exp".into(),
            generation: 1,
            owner_id: "tab-1".into(),
            sql: "DROP VIEW \"v_vip_orders\";".into(),
            write_capability: None,
            confirmed_target_name: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(no_confirm.code, ErrorCode::DangerousSqlConfirmationRequired);

    let no_cap = execute_sql_write_with_stores(
        "main",
        &registry,
        &caps,
        &audit,
        SqlExecuteWriteRequest {
            conn_id: "sq-exp".into(),
            generation: 1,
            owner_id: "tab-1".into(),
            sql: "DROP VIEW \"v_vip_orders\";".into(),
            write_capability: None,
            confirmed_target_name: Some("v_vip_orders".into()),
        },
    )
    .await
    .unwrap_err();
    assert_eq!(no_cap.code, ErrorCode::Forbidden);

    let ddl_cap = caps
        .issue(UnlockRequest {
            conn_id: "sq-exp".into(),
            generation: ConnectionGeneration(1),
            owner_id: "tab-1".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                sql_write: true,
                ddl: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(60),
            reason: "drop demo view".into(),
            ticket: "CHG-P0B-1".into(),
            reauth_token: ReauthToken::new("ok"),
        })
        .unwrap();

    let dropped = execute_sql_write_with_stores(
        "main",
        &registry,
        &caps,
        &audit,
        SqlExecuteWriteRequest {
            conn_id: "sq-exp".into(),
            generation: 1,
            owner_id: "tab-1".into(),
            sql: "DROP VIEW \"v_vip_orders\";".into(),
            write_capability: Some(ddl_cap.token_id),
            confirmed_target_name: Some("v_vip_orders".into()),
        },
    )
    .await
    .expect("confirmed drop view with DDL capability succeeds");
    assert!(dropped.is_ddl);
    assert_eq!(
        audit.record_status(&dropped.audit_id).unwrap().as_deref(),
        Some("committed")
    );
}
