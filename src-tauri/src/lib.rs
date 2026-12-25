pub mod api;
pub mod commands;
pub mod drivers;
pub mod protocol;
pub mod schema;
pub mod security;
pub mod sqlite;
pub mod storage;
pub mod tasks;

use crate::drivers::lease::ConnectionRegistry;
use crate::protocol::SPIKE_DATASET_ROWS;
use crate::sqlite::ensure_spike_dataset;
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
                .unwrap_or_else(|_| std::env::temp_dir().join("rivet-spike-1"));
            let db_path = base_dir.join("spike_100k.db");
            ensure_spike_dataset(&db_path, SPIKE_DATASET_ROWS)
                .expect("failed to initialize Spike 1 100k-row SQLite dataset");

            let manager = Arc::new(TaskManager::new(db_path, AclPolicy::default()));
            let registry = Arc::new(ConnectionRegistry::new());
            {
                let mgr_ref = Arc::clone(&manager);
                registry.on_revoke(Arc::new(move |conn_id, gen, reason| {
                    mgr_ref.cancel_connection_tasks(
                        conn_id,
                        gen.0,
                        &format!("connection revoked: {reason:?}"),
                    );
                }));
            }
            app.manage(manager);
            app.manage(registry);
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Destroyed) {
                if let Some(manager) = window.try_state::<Arc<TaskManager>>() {
                    manager.cancel_window_tasks(window.label());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::spike_dataset_info,
            commands::task_start,
            commands::task_ack,
            commands::task_cancel,
            commands::query::query_v1_start,
            commands::query::query_v1_ack,
            commands::query::query_v1_cancel,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Rivet Spike 1 Tauri application");
}
