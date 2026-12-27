use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::commands::transfer::RuntimeExportRoot;
use crate::settings::{AppSettings, AppSettingsStore, DiagnosticsInfoDto, UpdateChannel};
use crate::storage::audit_store::SqliteAuditStore;
use crate::storage::meta::MetaStore;
use crate::updater::{
    check_shiphub_update, current_app_version, current_arch, current_platform,
    download_verified_update, open_os_path_or_url, UpdateCheckResultDto, UpdateDownloadEvent,
    UpdateDownloadResultDto, UpdaterRuntimeState,
};
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::State;

pub struct RuntimeDataRoot(pub PathBuf);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageOpenDirRequest {
    pub target: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckRequest {
    #[serde(default)]
    pub channel: Option<UpdateChannel>,
    #[serde(default)]
    pub server_url: Option<String>,
    #[serde(default)]
    pub app_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadRequest {
    pub download_url: String,
    pub file_name: String,
    pub sha256: String,
    #[serde(default)]
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadCancelRequest {
    #[serde(default)]
    pub download_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOpenInstallerRequest {
    pub download_id: String,
}

#[tauri::command]
pub fn settings_get(settings_store: State<'_, Arc<AppSettingsStore>>) -> Result<AppSettings, ApiError> {
    Ok(settings_store.get())
}

#[tauri::command]
pub fn settings_save(
    settings_store: State<'_, Arc<AppSettingsStore>>,
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    settings: AppSettings,
) -> Result<AppSettings, ApiError> {
    let saved = settings_store.save(settings)?;
    audit_store.set_retention_days(i64::from(saved.audit_retention_days));
    Ok(saved)
}

#[tauri::command]
pub fn settings_reset(
    settings_store: State<'_, Arc<AppSettingsStore>>,
    audit_store: State<'_, Arc<SqliteAuditStore>>,
) -> Result<AppSettings, ApiError> {
    let saved = settings_store.reset()?;
    audit_store.set_retention_days(i64::from(saved.audit_retention_days));
    Ok(saved)
}

#[tauri::command]
pub fn diagnostics_get(
    data_root: State<'_, Arc<RuntimeDataRoot>>,
    export_root: State<'_, Arc<RuntimeExportRoot>>,
    updater: State<'_, Arc<UpdaterRuntimeState>>,
    meta: State<'_, Arc<MetaStore>>,
    audit_store: State<'_, Arc<SqliteAuditStore>>,
) -> Result<DiagnosticsInfoDto, ApiError> {
    let meta_db_path = meta.db_path().to_path_buf();
    let meta_db_bytes = std::fs::metadata(&meta_db_path)
        .map(|m| m.len())
        .unwrap_or(0);
    Ok(DiagnosticsInfoDto {
        app_version: current_app_version(),
        os: current_platform().to_string(),
        arch: current_arch().to_string(),
        data_dir: data_root.0.to_string_lossy().into_owned(),
        meta_db_path: meta_db_path.to_string_lossy().into_owned(),
        meta_db_bytes,
        export_dir: export_root.0.to_string_lossy().into_owned(),
        updates_dir: updater.updates_dir().to_string_lossy().into_owned(),
        connection_count: meta.count_connections().unwrap_or(0),
        saved_query_count: meta.count_saved_queries().unwrap_or(0),
        query_history_count: meta.count_query_history().unwrap_or(0),
        audit_record_count: audit_store.count_records().unwrap_or(0).max(0) as usize,
        audit_retention_days: audit_store.retention_days(),
    })
}

#[tauri::command]
pub fn storage_open_dir(
    data_root: State<'_, Arc<RuntimeDataRoot>>,
    export_root: State<'_, Arc<RuntimeExportRoot>>,
    updater: State<'_, Arc<UpdaterRuntimeState>>,
    request: StorageOpenDirRequest,
) -> Result<(), ApiError> {
    let dir: PathBuf = match request.target.as_str() {
        "data" => data_root.0.clone(),
        "exports" => export_root.0.clone(),
        "updates" => updater.updates_dir().to_path_buf(),
        other => {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                format!("不允许打开未授权的目录类型 '{other}'"),
            ));
        }
    };
    std::fs::create_dir_all(&dir).map_err(|e| {
        ApiError::new(ErrorCode::Internal, format!("创建目标目录失败: {e}"))
    })?;
    open_os_path_or_url(&dir.to_string_lossy())
}

#[tauri::command]
pub fn storage_clear_query_history(meta: State<'_, Arc<MetaStore>>) -> Result<usize, ApiError> {
    meta.clear_query_history().map_err(ApiError::from)
}

#[tauri::command]
pub async fn update_check(
    settings_store: State<'_, Arc<AppSettingsStore>>,
    request: Option<UpdateCheckRequest>,
) -> Result<UpdateCheckResultDto, ApiError> {
    let cfg = settings_store.get();
    let req = request.unwrap_or(UpdateCheckRequest {
        channel: None,
        server_url: None,
        app_id: None,
    });
    let channel = req.channel.unwrap_or(cfg.update_channel);
    let server_url = req
        .server_url
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(cfg.update_server_url);
    let app_id = req
        .app_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(cfg.update_app_id);

    check_shiphub_update(
        &server_url,
        &app_id,
        channel,
        &current_app_version(),
        &cfg.update_device_id,
    )
    .await
}

#[tauri::command]
pub async fn update_download(
    updater: State<'_, Arc<UpdaterRuntimeState>>,
    request: UpdateDownloadRequest,
    on_event: Channel<UpdateDownloadEvent>,
) -> Result<UpdateDownloadResultDto, ApiError> {
    download_verified_update(
        updater.as_ref(),
        &request.download_url,
        &request.file_name,
        &request.sha256,
        request.size_bytes,
        |ev| {
            let _ = on_event.send(ev);
        },
    )
    .await
}

#[tauri::command]
pub fn update_download_cancel(
    updater: State<'_, Arc<UpdaterRuntimeState>>,
    request: Option<UpdateDownloadCancelRequest>,
) -> Result<usize, ApiError> {
    let id = request.and_then(|r| r.download_id);
    Ok(updater.cancel_download(id.as_deref()))
}

#[tauri::command]
pub fn update_open_installer(
    updater: State<'_, Arc<UpdaterRuntimeState>>,
    request: UpdateOpenInstallerRequest,
) -> Result<(), ApiError> {
    let verified_path = updater.resolve_verified(&request.download_id)?;
    open_os_path_or_url(&verified_path.to_string_lossy())
}

#[tauri::command]
pub fn update_open_download_page(
    settings_store: State<'_, Arc<AppSettingsStore>>,
) -> Result<String, ApiError> {
    let cfg = settings_store.get();
    let page_url = format!("{}/download/{}", cfg.update_server_url, cfg.update_app_id);
    open_os_path_or_url(&page_url)?;
    Ok(page_url)
}
