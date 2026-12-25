pub mod api;
pub mod commands;
pub mod drivers;
pub mod protocol;
pub mod schema;
pub mod security;
pub mod sqlite;
pub mod storage;
pub mod tasks;

use crate::commands::transfer::RuntimeExportRoot;
use crate::drivers::lease::ConnectionRegistry;
use crate::drivers::sqlite::SqliteDriver;
use crate::drivers::{DriverConnectionConfig, EngineDriver, EngineKind};
use crate::protocol::SPIKE_DATASET_ROWS;
use crate::security::capability::{CapabilityStore, InMemoryCapabilityStore};
use crate::security::keyring::{CredentialStore, OsKeyringStore};
use crate::security::masking::DefaultMaskingPolicy;
use crate::sqlite::ensure_spike_dataset;
use crate::storage::audit_store::SqliteAuditStore;
use crate::storage::meta::MetaStore;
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

            let meta_db_path = base_dir.join("rivet_meta.db");
            let meta_store =
                Arc::new(MetaStore::open(&meta_db_path).expect("failed to open rivet_meta.db"));
            let audit_store = Arc::new(
                SqliteAuditStore::open(&meta_db_path, 30)
                    .expect("failed to initialize SqliteAuditStore"),
            );
            let export_root = Arc::new(RuntimeExportRoot(base_dir.join("exports")));
            let _ = std::fs::create_dir_all(&export_root.0);

            let manager = Arc::new(TaskManager::new(db_path.clone(), AclPolicy::default()));
            let registry = Arc::new(ConnectionRegistry::new());
            let credentials: Arc<dyn CredentialStore> = Arc::new(OsKeyringStore::default());
            let capabilities: Arc<dyn CapabilityStore> = Arc::new(InMemoryCapabilityStore::new());
            let masking = Arc::new(DefaultMaskingPolicy::new());
            let scoped_files = Arc::new(ScopedFileRegistry::new());

            // Register the real default local SQLite connection (`sqlite-default`) into ConnectionRegistry
            // so `query_v1_start` NEVER falls back to an unregistered implicit database.
            let default_sqlite_driver = SqliteDriver::new();
            default_sqlite_driver.register_local_path("sqlite-default", db_path.clone());
            registry
                .register(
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
                    Arc::new(EngineDriver::Sqlite(default_sqlite_driver)),
                )
                .expect("failed to register default sqlite connection");

            // Wire cascading revocation across TaskManager, CapabilityStore, and DefaultMaskingPolicy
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

            app.manage(manager);
            app.manage(registry);
            app.manage(meta_store);
            app.manage(credentials);
            app.manage(capabilities);
            app.manage(masking);
            app.manage(audit_store);
            app.manage(scoped_files);
            app.manage(export_root);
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
            // Connection lifecycle, URI parsing, schema introspection, and PROD unlock
            commands::connection::connection_parse_uri,
            commands::connection::connection_list,
            commands::connection::connection_create,
            commands::connection::connection_ping,
            commands::connection::connection_close,
            commands::connection::schema_snapshot,
            commands::connection::conn_unlock_prod,
            // Optimistic grid commit with AEAD audit
            commands::mutation::grid_commit_tx,
            // Scoped transfer handles, streaming RFC-4180 CSV import, and atomic export
            commands::transfer::transfer_register_scoped_file,
            commands::transfer::import_start,
            commands::transfer::export_start,
            // Three-engine DDL Migration Planner and gated execution
            commands::schema::ddl_plan,
            commands::schema::ddl_execute,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Rivet Tauri application");
}
