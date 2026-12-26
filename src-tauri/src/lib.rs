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
            let scoped_files = Arc::new(ScopedFileRegistry::new());
            let ddl_plans = Arc::new(DdlPlanStore::new());
            let transfers = Arc::new(TransferTaskRegistry::new());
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
                    host: None,
                    port: None,
                    database_name: db_path.to_string_lossy().into_owned(),
                    username: None,
                    credential_ref: None,
                    tls_config_json: "{}".into(),
                    ssh_config_json: "{}".into(),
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
                        host: None,
                        port: None,
                        database: db_path.to_string_lossy().into_owned(),
                        username: None,
                        credential_ref: None,
                        ephemeral_uri: None,
                        read_only: true,
                    },
                    Environment::Dev,
                    Arc::new(EngineDriver::Sqlite(default_sqlite_driver)),
                )
                .expect("failed to register default sqlite connection");
            registry.set_display_name("sqlite-default", "sample_ecommerce.db".into());

            // R2-06: Restore persisted local SQLite connections immediately, and restore saved
            // remote PostgreSQL/MySQL connections asynchronously using OS Keyring credentials.
            let mut remote_to_restore = Vec::new();
            if let Ok(saved_conns) = meta_store.list_connections() {
                for rec in saved_conns {
                    if rec.id == "sqlite-default" {
                        registry.set_display_name("sqlite-default", rec.name);
                        continue;
                    }
                    if rec.engine == EngineKind::Sqlite {
                        let path = PathBuf::from(&rec.database_name);
                        if path.exists() {
                            let drv = SqliteDriver::new();
                            drv.register_local_path(&rec.id, path);
                            let cid = rec.id.clone();
                            let cname = rec.name.clone();
                            let _ = registry.register_with_environment(
                                DriverConnectionConfig {
                                    conn_id: rec.id,
                                    engine: EngineKind::Sqlite,
                                    host: rec.host,
                                    port: rec.port,
                                    database: rec.database_name,
                                    username: rec.username,
                                    credential_ref: rec.credential_ref,
                                    ephemeral_uri: None,
                                    read_only: rec.readonly_default
                                        || rec.environment == Environment::Prod,
                                },
                                rec.environment,
                                Arc::new(EngineDriver::Sqlite(drv)),
                            );
                            registry.set_display_name(&cid, cname);
                        }
                    } else {
                        remote_to_restore.push(rec);
                    }
                }
            }

            if !remote_to_restore.is_empty() {
                let reg_clone = Arc::clone(&registry);
                let cred_clone = Arc::clone(&credentials);
                tauri::async_runtime::spawn(async move {
                    use crate::commands::connection::build_remote_ephemeral_uri;
                    use crate::drivers::mysql::MysqlDriver;
                    use crate::drivers::postgres::PostgresDriver;
                    use crate::drivers::RivetDriver;
                    use crate::security::keyring::{CredentialKind, CredentialRef};

                    for rec in remote_to_restore {
                        let use_tls =
                            serde_json::from_str::<serde_json::Value>(&rec.tls_config_json)
                                .ok()
                                .and_then(|v| v.get("enabled").and_then(|b| b.as_bool()))
                                .unwrap_or(false);
                        let mut pwd: Option<String> = None;
                        if let Some(ref cref_str) = rec.credential_ref {
                            if let Ok(cref) = CredentialRef::parse(cref_str) {
                                if let Ok(sec) =
                                    cred_clone.get(CredentialKind::DatabasePassword, &cref)
                                {
                                    if let Ok(s) = std::str::from_utf8(sec.as_bytes()) {
                                        if !s.is_empty() {
                                            pwd = Some(s.to_string());
                                        }
                                    }
                                }
                            }
                        }
                        let Ok(ephemeral_uri) = build_remote_ephemeral_uri(
                            rec.engine,
                            rec.host.as_deref(),
                            rec.port,
                            &rec.database_name,
                            rec.username.as_deref(),
                            pwd.as_deref(),
                            use_tls,
                        ) else {
                            continue;
                        };
                        let effective_ro =
                            rec.readonly_default || rec.environment == Environment::Prod;
                        let connect_cfg = DriverConnectionConfig {
                            conn_id: rec.id.clone(),
                            engine: rec.engine,
                            host: rec.host.clone(),
                            port: rec.port,
                            database: rec.database_name.clone(),
                            username: rec.username.clone(),
                            credential_ref: rec.credential_ref.clone(),
                            ephemeral_uri,
                            read_only: effective_ro,
                        };
                        let connected: Option<Arc<EngineDriver>> = match rec.engine {
                            EngineKind::Postgres => {
                                let d = PostgresDriver::new();
                                if d.connect(connect_cfg.clone()).await.is_ok() {
                                    Some(Arc::new(EngineDriver::Postgres(d)))
                                } else {
                                    None
                                }
                            }
                            EngineKind::Mysql => {
                                let d = MysqlDriver::new();
                                if d.connect(connect_cfg.clone()).await.is_ok() {
                                    Some(Arc::new(EngineDriver::Mysql(d)))
                                } else {
                                    None
                                }
                            }
                            EngineKind::Sqlite => None,
                        };
                        if let Some(driver) = connected {
                            let safe_cfg = DriverConnectionConfig {
                                ephemeral_uri: None,
                                ..connect_cfg
                            };
                            if reg_clone
                                .register_with_environment(safe_cfg, rec.environment, driver)
                                .is_ok()
                            {
                                reg_clone.set_display_name(&rec.id, rec.name);
                            }
                        }
                    }
                });
            }

            // Wire cascading revocation across TaskManager, CapabilityStore, DefaultMaskingPolicy, and DdlPlanStore
            {
                let mgr_ref = Arc::clone(&manager);
                let cap_ref = Arc::clone(&capabilities);
                let mask_ref = Arc::clone(&masking);
                let ddl_ref = Arc::clone(&ddl_plans);
                registry.on_revoke(Arc::new(move |conn_id, gen, reason| {
                    mgr_ref.cancel_connection_tasks(
                        conn_id,
                        gen.0,
                        &format!("connection revoked: {reason:?}"),
                    );
                    cap_ref.revoke(conn_id, gen);
                    mask_ref.revoke_conn_reveals(conn_id);
                    ddl_ref.revoke_conn(conn_id);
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
            commands::query::sql_execute_write,
            // Connection lifecycle, URI parsing, schema introspection, and PROD unlock/relock
            commands::connection::connection_parse_uri,
            commands::connection::connection_list,
            commands::connection::connection_create,
            commands::connection::connection_update,
            commands::connection::connection_delete,
            commands::connection::connection_ping,
            commands::connection::connection_close,
            commands::connection::schema_snapshot,
            commands::connection::conn_unlock_prod,
            commands::connection::conn_relock_prod,
            // Optimistic grid commit with AEAD audit
            commands::mutation::grid_commit_tx,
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
            // Workspace saved queries & schema-hash-keyed ER diagram layouts (T4-01)
            commands::workspace::saved_query_list,
            commands::workspace::saved_query_save,
            commands::workspace::saved_query_delete,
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running Rivet Tauri application");
}
