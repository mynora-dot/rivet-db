pub mod ai;
pub mod api;
pub mod commands;
pub mod drivers;
pub mod protocol;
pub mod schema;
pub mod security;
pub mod sqlite;
pub mod storage;
pub mod tasks;

use crate::ai::AiConfigStore;
use crate::commands::schema::DdlPlanStore;
use crate::commands::transaction::SqlTransactionManager;
use crate::commands::transfer::{RuntimeExportRoot, TransferTaskRegistry};
use crate::drivers::lease::ConnectionRegistry;
use crate::drivers::redis::RedisWorkbenchRegistry;
use crate::drivers::sqlite::SqliteDriver;
use crate::drivers::{DriverConnectionConfig, EngineDriver, EngineKind};
use crate::protocol::SPIKE_DATASET_ROWS;
use crate::security::capability::{CapabilityStore, InMemoryCapabilityStore};
use crate::security::keyring::{CredentialStore, OsKeyringStore};
use crate::security::masking::DefaultMaskingPolicy;
use crate::sqlite::{ensure_sample_ecommerce_tables, ensure_spike_dataset};
use crate::storage::audit_store::SqliteAuditStore;
use crate::storage::meta::{Environment, MetaStore, NewConnectionRecord};
use crate::storage::paths::ScopedFileRegistry;
use crate::tasks::{AclPolicy, TaskManager};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{Manager, WindowEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let base_dir: PathBuf = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("rivet-db"));
            std::fs::create_dir_all(&base_dir).expect("failed to create Rivet app data directory");

            let db_path = base_dir.join("spike_100k.db");
            ensure_spike_dataset(&db_path, SPIKE_DATASET_ROWS)
                .expect("failed to initialize Spike 1 100k-row SQLite dataset");
            let _ = ensure_sample_ecommerce_tables(&db_path);

            let meta_db_path = base_dir.join("rivet_meta.db");
            let meta_store =
                Arc::new(MetaStore::open(&meta_db_path).expect("failed to open rivet_meta.db"));
            let credentials: Arc<dyn CredentialStore> = Arc::new(OsKeyringStore::default());

            // R2-03: Load persistent versioned audit master key from OS Keyring so historical
            // ciphertexts remain decryptable across restarts (fail-closed if key missing on non-empty DB).
            let audit_store = Arc::new(
                SqliteAuditStore::open_with_credential_store(
                    &meta_db_path,
                    30,
                    credentials.as_ref(),
                )
                .expect("failed to initialize persistent keyring-backed SqliteAuditStore"),
            );
            let export_root = Arc::new(RuntimeExportRoot(base_dir.join("exports")));
            let _ = std::fs::create_dir_all(&export_root.0);

            let manager = Arc::new(TaskManager::new(db_path.clone(), AclPolicy::default()));
            let registry = Arc::new(ConnectionRegistry::new());
            let capabilities: Arc<dyn CapabilityStore> = Arc::new(InMemoryCapabilityStore::new());
            let masking = Arc::new(DefaultMaskingPolicy::new());
            let _ = crate::commands::ops::sync_pii_rules_to_masking(&meta_store, &masking);
            let scoped_files = Arc::new(ScopedFileRegistry::new());
            let ddl_plans = Arc::new(DdlPlanStore::new());
            let transfers = Arc::new(TransferTaskRegistry::new());
            let tx_manager = Arc::new(SqlTransactionManager::new());
            let ai_store = Arc::new(AiConfigStore::new());
            let redis_registry = Arc::new(RedisWorkbenchRegistry::new());

            // R2-17: Idempotently persist built-in `sqlite-default` in `rivet_meta.db::connections`
            // so `audit_records.connection_id` FK constraints never fail on the default database.
            let _ = meta_store.ensure_connection_with_id(
                "sqlite-default",
                NewConnectionRecord {
                    name: "sample_ecommerce.db".into(),
                    engine: EngineKind::Sqlite,
                    environment: Environment::Dev,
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
            );

            // Register the real default local SQLite connection (`sqlite-default`) with explicit DEV environment
            let default_sqlite_driver = SqliteDriver::new();
            default_sqlite_driver.register_local_path("sqlite-default", db_path.clone());
            registry
                .register_with_environment(
                    DriverConnectionConfig {
                        conn_id: "sqlite-default".into(),
                        engine: EngineKind::Sqlite,
                        database: db_path.to_string_lossy().into_owned(),
                        default_schema: Some("main".into()),
                        read_only: true,
                        ..Default::default()
                    },
                    Environment::Dev,
                    Arc::new(EngineDriver::Sqlite(default_sqlite_driver)),
                )
                .expect("failed to register default sqlite connection");
            registry.set_display_name("sqlite-default", "sample_ecommerce.db".into());

            // R2-06 / P0-A: Hydrate ALL persisted connections immediately into `ConnectionRegistry`
            // (preserving group, favorite, sort_order, default_schema, TLS/SSH/Proxy configs).
            // Local SQLite missing files are registered as `Degraded` with actionable `FileNotFound`
            // diagnostics instead of disappearing silently; remote PG/MySQL start as `Connecting`
            // and transition to `Ready` or `Degraded` asynchronously using OS Keyring credentials.
            let mut remote_to_restore = Vec::new();
            if let Ok(saved_conns) = meta_store.list_connections() {
                use crate::api::connection::{
                    classify_connection_error, ProxyConfig, SshConfig, TlsConfig,
                };
                use crate::drivers::lease::{ConnectionOrgMetadata, ConnectionState};

                for rec in saved_conns {
                    if rec.id == "sqlite-default" {
                        let _ = registry.update_org_metadata(
                            "sqlite-default",
                            rec.group_name,
                            rec.favorite,
                            Some(rec.sort_order),
                        );
                        if let Some(ts) = rec.last_connected_at {
                            registry.set_last_connected_at("sqlite-default", ts);
                        }
                        registry.set_display_name("sqlite-default", rec.name);
                        continue;
                    }
                    let tls = TlsConfig::from_json_compat(&rec.tls_config_json);
                    let ssh = SshConfig::from_json_compat(&rec.ssh_config_json);
                    let proxy = ProxyConfig::from_json_compat(&rec.proxy_config_json);
                    let effective_ro =
                        rec.readonly_default || rec.environment == Environment::Prod;
                    let org = ConnectionOrgMetadata {
                        group_name: rec.group_name.clone(),
                        favorite: rec.favorite,
                        sort_order: rec.sort_order,
                        last_connected_at: rec.last_connected_at.clone(),
                    };
                    let base_cfg = DriverConnectionConfig {
                        conn_id: rec.id.clone(),
                        engine: rec.engine,
                        host: rec.host.clone(),
                        port: rec.port,
                        database: rec.database_name.clone(),
                        default_schema: rec.default_schema.clone(),
                        username: rec.username.clone(),
                        credential_ref: rec.credential_ref.clone(),
                        ephemeral_uri: None,
                        read_only: effective_ro,
                        tls,
                        ssh,
                        proxy,
                        resolved_secrets: Default::default(),
                    };

                    if rec.engine == EngineKind::Sqlite {
                        let path = PathBuf::from(&rec.database_name);
                        if path.exists() {
                            let drv = SqliteDriver::new();
                            drv.register_local_path(&rec.id, path);
                            let _ = registry.register_with_metadata(
                                base_cfg,
                                rec.environment,
                                Some(rec.name),
                                org,
                                ConnectionState::Ready,
                                None,
                                Some(Arc::new(EngineDriver::Sqlite(drv))),
                            );
                        } else {
                            let diag = classify_connection_error(
                                "startup",
                                &format!("SQLite file not found: {}", rec.database_name),
                                EngineKind::Sqlite,
                            );
                            let _ = registry.register_with_metadata(
                                base_cfg,
                                rec.environment,
                                Some(rec.name),
                                org,
                                ConnectionState::Degraded,
                                Some(diag),
                                None,
                            );
                        }
                    } else {
                        let _ = registry.register_with_metadata(
                            base_cfg,
                            rec.environment,
                            Some(rec.name.clone()),
                            org,
                            ConnectionState::Connecting,
                            None,
                            None,
                        );
                        remote_to_restore.push(rec);
                    }
                }
            }

            if !remote_to_restore.is_empty() {
                let reg_clone = Arc::clone(&registry);
                let cred_clone = Arc::clone(&credentials);
                let meta_clone = Arc::clone(&meta_store);
                tauri::async_runtime::spawn(async move {
                    use crate::commands::connection::reconnect_connection_with_stores;
                    for rec in remote_to_restore {
                        let _ = reconnect_connection_with_stores(
                            &reg_clone,
                            &meta_clone,
                            cred_clone.as_ref(),
                            &rec.id,
                        )
                        .await;
                    }
                });
            }

            // Wire cascading revocation across TaskManager, CapabilityStore, DefaultMaskingPolicy, DdlPlanStore, and SqlTransactionManager
            {
                let mgr_ref = Arc::clone(&manager);
                let cap_ref = Arc::clone(&capabilities);
                let mask_ref = Arc::clone(&masking);
                let ddl_ref = Arc::clone(&ddl_plans);
                let tx_ref = Arc::clone(&tx_manager);
                registry.on_revoke(Arc::new(move |conn_id, gen, reason| {
                    mgr_ref.cancel_connection_tasks(
                        conn_id,
                        gen.0,
                        &format!("connection revoked: {reason:?}"),
                    );
                    cap_ref.revoke(conn_id, gen);
                    mask_ref.revoke_conn_reveals(conn_id);
                    ddl_ref.revoke_conn(conn_id);
                    tx_ref.rollback_connection(conn_id, Some(gen.0));
                }));
            }

            app.manage(manager);
            app.manage(registry);
            app.manage(meta_store);
            app.manage(credentials);
            app.manage(capabilities);
            app.manage(masking);
            app.manage(audit_store);
            app.manage(scoped_files);
            app.manage(export_root);
            app.manage(ddl_plans);
            app.manage(transfers);
            app.manage(tx_manager);
            app.manage(ai_store);
            app.manage(redis_registry);
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Destroyed) {
                if let Some(manager) = window.try_state::<Arc<TaskManager>>() {
                    manager.cancel_window_tasks(window.label());
                }
                if let Some(capabilities) = window.try_state::<Arc<dyn CapabilityStore>>() {
                    capabilities.revoke_window(window.label());
                }
                if let Some(masking) = window.try_state::<Arc<DefaultMaskingPolicy>>() {
                    masking.revoke_all_reveals();
                }
                if let Some(transfers) = window.try_state::<Arc<TransferTaskRegistry>>() {
                    let _ = transfers.cancel_all();
                }
                if let Some(tx_mgr) = window.try_state::<Arc<SqlTransactionManager>>() {
                    let _ = tx_mgr.rollback_window(window.label());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            // Frozen Spike 1 contract
            commands::spike_dataset_info,
            commands::task_start,
            commands::task_ack,
            commands::task_cancel,
            // Versioned streaming query v1 (SQLite / Postgres / MySQL + SqlGuard + MaskingPolicy)
            commands::query::query_v1_start,
            commands::query::query_v1_ack,
            commands::query::query_v1_cancel,
            commands::query::sql_analyze,
            commands::query::sql_execute_write,
            commands::transaction::sql_tx_status,
            commands::transaction::sql_tx_begin,
            commands::transaction::sql_tx_commit,
            commands::transaction::sql_tx_rollback,
            commands::transaction::sql_tx_savepoint,
            commands::transaction::sql_tx_exec,
            // Connection lifecycle, URI parsing, schema introspection, and PROD unlock/relock
            commands::connection::connection_parse_uri,
            commands::connection::connection_list,
            commands::connection::connection_pick_file,
            commands::connection::connection_test,
            commands::connection::connection_create,
            commands::connection::connection_update,
            commands::connection::connection_update_meta,
            commands::connection::connection_reorder,
            commands::connection::connection_duplicate,
            commands::connection::connection_reconnect,
            commands::connection::connection_delete,
            commands::connection::connection_ping,
            commands::connection::connection_close,
            commands::connection::connection_discover_catalog,
            commands::connection::schema_snapshot,
            commands::schema::schema_list_objects,
            commands::schema::schema_object_detail,
            commands::connection::conn_unlock_prod,
            commands::connection::conn_relock_prod,
            // Optimistic grid commit with AEAD audit & DataGrid v2 (FK Peek / BLOB / Exact Count)
            commands::mutation::grid_commit_tx,
            commands::grid::grid_fk_peek,
            commands::grid::grid_read_blob,
            commands::grid::grid_table_count,
            // Scoped transfer handles, file staging, cancellation, streaming CSV import, and atomic export
            commands::transfer::transfer_register_scoped_file,
            commands::transfer::transfer_stage_import_bytes,
            commands::transfer::transfer_cancel,
            commands::transfer::import_start,
            commands::transfer::export_start,
            // Three-engine DDL Migration Planner, plan-bound execution, and Schema Diff (T4-02)
            commands::schema::ddl_plan,
            commands::schema::ddl_execute,
            commands::schema::schema_diff,
            // Workspace saved queries, persisted query history, & schema-hash-keyed ER diagram layouts (T4-01 / P0-C)
            commands::workspace::saved_query_list,
            commands::workspace::saved_query_save,
            commands::workspace::saved_query_delete,
            commands::workspace::query_history_list,
            commands::workspace::query_history_record,
            commands::workspace::er_layout_get,
            commands::workspace::er_layout_save,
            // BYOK / Ollama Schema-Only AI SQL Assistant (T4-03)
            commands::ai::ai_config_get,
            commands::ai::ai_config_save,
            commands::ai::ai_generate_sql,
            // Redis Workbench (T4-04: cursor SCAN + command allowlist + WriteCapability)
            commands::redis::redis_session_list,
            commands::redis::redis_session_connect,
            commands::redis::redis_scan,
            commands::redis::redis_exec,
            // P1 Ops & Maintenance Loop: Backup/Restore, AEAD Audit Viewer, PII Rules, Activity Monitor
            commands::ops::backup_start,
            commands::ops::restore_preview,
            commands::ops::restore_execute,
            commands::ops::audit_list,
            commands::ops::audit_detail,
            commands::ops::audit_export,
            commands::ops::pii_rule_list,
            commands::ops::pii_rule_save,
            commands::ops::pii_rule_delete,
            commands::ops::activity_snapshot,
            commands::ops::activity_cancel_session,
            // P1-Pro: Cross-table & cross-connection lossless Data Diff & atomic Data Sync
            commands::data_sync::data_diff_preview,
            commands::data_sync::data_sync_execute,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Rivet Tauri application");
}
