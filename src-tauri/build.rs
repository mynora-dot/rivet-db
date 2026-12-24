fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "task_start",
        "task_ack",
        "task_cancel",
        "spike_dataset_info",
        "query_v1_start",
        "query_v1_ack",
        "query_v1_cancel",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("failed to run tauri-build");
}
