fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "task_start",
        "task_ack",
        "task_cancel",
        "spike_dataset_info",
        "query_v1_start",
        "query_v1_ack",
        "query_v1_cancel",
        "connection_parse_uri",
        "connection_list",
        "connection_create",
        "connection_ping",
        "connection_close",
        "schema_snapshot",
        "conn_unlock_prod",
        "grid_commit_tx",
        "transfer_register_scoped_file",
        "import_start",
        "export_start",
        "ddl_plan",
        "ddl_execute",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("failed to run tauri-build");
}
