use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::settings::{validate_shiphub_app_id, validate_shiphub_server_url, UpdateChannel};
use chrono::Utc;
use futures_util::StreamExt;
use ring::digest::{Context as DigestContext, SHA256};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use url::Url;
use uuid::Uuid;

pub fn current_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

pub fn current_platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "macos",
        _ => "linux",
    }
}

pub fn current_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "x86",
        "arm" => "armv7",
        other => other,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateCheckStatus {
    UpToDate,
    UpdateAvailable,
    NotConfigured,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAssetDto {
    pub file_name: String,
    pub platform: String,
    pub arch: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub storage: String,
    pub download_url: String,
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResultDto {
    pub status: UpdateCheckStatus,
    pub message: Option<String>,
    pub current_version: String,
    pub platform: String,
    pub arch: String,
    pub server_url: String,
    pub app_id: String,
    pub channel: String,
    pub checked_at: String,
    pub has_update: bool,
    pub force_update: bool,
    pub min_supported_version: Option<String>,
    pub latest_version: Option<String>,
    pub tag_name: Option<String>,
    pub published_at: Option<String>,
    pub changelog: Option<String>,
    pub asset: Option<UpdateAssetDto>,
    pub download_page_url: String,
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "event")]
pub enum UpdateDownloadEvent {
    Started {
        download_id: String,
        file_name: String,
        total_bytes: u64,
    },
    Progress {
        download_id: String,
        downloaded_bytes: u64,
        total_bytes: u64,
    },
    Verifying {
        download_id: String,
    },
    Completed {
        download_id: String,
        file_name: String,
        file_path: String,
        sha256: String,
        size_bytes: u64,
        reused_cache: bool,
    },
    Cancelled {
        download_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadResultDto {
    pub download_id: String,
    pub file_name: String,
    pub file_path: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub reused_cache: bool,
}

#[derive(Debug, Deserialize)]
struct ShipHubEnvelope<T> {
    code: i64,
    message: String,
    data: Option<T>,
    #[serde(default)]
    request_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ShipHubUpdateData {
    #[serde(default)]
    has_update: bool,
    #[serde(default)]
    force_update: bool,
    #[serde(default)]
    min_supported_version: String,
    #[serde(default)]
    latest_version: String,
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    channel: String,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    changelog: String,
    #[serde(default)]
    asset: Option<ShipHubAsset>,
}

#[derive(Debug, Deserialize)]
struct ShipHubAsset {
    file_name: String,
    platform: String,
    arch: String,
    size_bytes: u64,
    sha256: String,
    #[serde(default)]
    storage: String,
    download_url: String,
    #[serde(default)]
    expires_at: Option<String>,
}

#[derive(Debug, Clone)]
struct VerifiedUpdateEntry {
    file_path: PathBuf,
    sha256: String,
}

pub struct UpdaterRuntimeState {
    updates_dir: PathBuf,
    verified_downloads: Mutex<HashMap<String, VerifiedUpdateEntry>>,
    active_cancellations: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl UpdaterRuntimeState {
    pub fn new(updates_dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&updates_dir);
        Self {
            updates_dir,
            verified_downloads: Mutex::new(HashMap::new()),
            active_cancellations: Mutex::new(HashMap::new()),
        }
    }

    pub fn updates_dir(&self) -> &Path {
        &self.updates_dir
    }

    pub fn register_cancellation(&self, download_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        self.active_cancellations
            .lock()
            .unwrap()
            .insert(download_id.to_string(), Arc::clone(&flag));
        flag
    }

    pub fn unregister_cancellation(&self, download_id: &str) {
        self.active_cancellations
            .lock()
            .unwrap()
            .remove(download_id);
    }

    pub fn cancel_download(&self, download_id: Option<&str>) -> usize {
        let map = self.active_cancellations.lock().unwrap();
        if let Some(id) = download_id {
            if let Some(flag) = map.get(id) {
                flag.store(true, Ordering::SeqCst);
                return 1;
            }
            return 0;
        }
        let mut count = 0;
        for flag in map.values() {
            flag.store(true, Ordering::SeqCst);
            count += 1;
        }
        count
    }

    pub fn register_verified(&self, download_id: String, file_path: PathBuf, sha256: String) {
        self.verified_downloads
            .lock()
            .unwrap()
            .insert(download_id, VerifiedUpdateEntry { file_path, sha256 });
    }

    pub fn resolve_verified(&self, download_id: &str) -> Result<PathBuf, ApiError> {
        let entry = self
            .verified_downloads
            .lock()
            .unwrap()
            .get(download_id)
            .cloned()
            .ok_or_else(|| {
                ApiError::new(
                    ErrorCode::InvalidRequest,
                    "未找到已校验的安装包记录，请先下载更新",
                )
            })?;

        if !entry.file_path.exists() {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "已下载的安装包不存在，请重新下载",
            ));
        }

        // Re-verify SHA-256 before launching installer to prevent post-download tampering
        let actual_sha = compute_file_sha256(&entry.file_path)?;
        if !actual_sha.eq_ignore_ascii_case(&entry.sha256) {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "启动安装器前二次 SHA-256 校验失败，已阻止运行",
            ));
        }

        Ok(entry.file_path)
    }
}

pub fn build_shiphub_check_url(
    server_url: &str,
    app_id: &str,
    platform: &str,
    arch: &str,
    channel: UpdateChannel,
    current_version: &str,
    device_id: &str,
) -> Result<Url, ApiError> {
    let base = validate_shiphub_server_url(server_url)?;
    let valid_app = validate_shiphub_app_id(app_id)?;
    let endpoint = format!("{base}/api/v1/apps/{valid_app}/updates/latest");
    let mut url = Url::parse(&endpoint).map_err(|e| {
        ApiError::new(
            ErrorCode::InvalidRequest,
            format!("无法构造 ShipHub 更新检查地址: {e}"),
        )
    })?;
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("platform", platform);
        pairs.append_pair("arch", arch);
        pairs.append_pair("channel", channel.as_query_str());
        if !current_version.trim().is_empty() {
            pairs.append_pair("current_version", current_version.trim());
        }
        if !device_id.trim().is_empty() {
            pairs.append_pair("device_id", device_id.trim());
        }
    }
    Ok(url)
}

pub fn validate_download_url(raw: &str) -> Result<Url, ApiError> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|e| {
        ApiError::new(
            ErrorCode::InvalidRequest,
            format!("更新包下载链接无效: {e}"),
        )
    })?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ApiError::new(
            ErrorCode::Forbidden,
            "更新包下载链接不允许包含内嵌凭据",
        ));
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if host.is_empty()
        || host.starts_with("169.254.")
        || host == "metadata.google.internal"
        || host == "metadata"
    {
        return Err(ApiError::new(
            ErrorCode::Forbidden,
            "更新包下载主机被安全策略拦截",
        ));
    }
    let is_loopback = matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1");
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" if is_loopback => Ok(parsed),
        _ => Err(ApiError::new(
            ErrorCode::Forbidden,
            "更新包下载链接必须使用 HTTPS 协议",
        )),
    }
}

pub fn sanitize_update_filename(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
    {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "更新包文件名包含非法路径字符",
        ));
    }
    let safe: String = trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if safe.is_empty() || safe.starts_with('.') {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "更新包文件名无效",
        ));
    }
    Ok(safe)
}

pub fn validate_sha256_hex(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "更新包缺少有效的 64 位 SHA-256 校验值",
        ));
    }
    Ok(trimmed)
}

fn hex_encode(bytes: &[u8]) -> String {
    const LUT: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(LUT[(b >> 4) as usize] as char);
        out.push(LUT[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn compute_file_sha256(path: &Path) -> Result<String, ApiError> {
    let mut file = File::open(path).map_err(|e| {
        ApiError::new(
            ErrorCode::Internal,
            format!("无法读取安装包以校验 SHA-256: {e}"),
        )
    })?;
    let mut ctx = DigestContext::new(&SHA256);
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| {
            ApiError::new(ErrorCode::Internal, format!("读取安装包失败: {e}"))
        })?;
        if n == 0 {
            break;
        }
        ctx.update(&buf[..n]);
    }
    Ok(hex_encode(ctx.finish().as_ref()))
}

pub async fn check_shiphub_update(
    server_url: &str,
    app_id: &str,
    channel: UpdateChannel,
    current_version: &str,
    device_id: &str,
) -> Result<UpdateCheckResultDto, ApiError> {
    let platform = current_platform();
    let arch = current_arch();
    let base_url = validate_shiphub_server_url(server_url)?;
    let valid_app = validate_shiphub_app_id(app_id)?;
    let url = build_shiphub_check_url(
        &base_url,
        &valid_app,
        platform,
        arch,
        channel,
        current_version,
        device_id,
    )?;
    let download_page_url = format!("{base_url}/download/{valid_app}");
    let checked_at = Utc::now().to_rfc3339();

    let client = reqwest::Client::builder()
        .user_agent(format!("Rivet/{current_version} ({platform}; {arch})"))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| {
            ApiError::new(
                ErrorCode::Internal,
                format!("初始化更新 HTTP 客户端失败: {e}"),
            )
        })?;

    let resp = client.get(url).send().await.map_err(|e| {
        ApiError::new(
            ErrorCode::ConnectionFailed,
            format!("无法连接 ShipHub 更新服务（{base_url}）: {e}"),
        )
    })?;

    let status_code = resp.status();
    let retry_after = resp
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    if status_code == reqwest::StatusCode::NOT_FOUND {
        return Ok(UpdateCheckResultDto {
            status: UpdateCheckStatus::NotConfigured,
            message: Some(format!(
                "ShipHub 尚未创建应用「{valid_app}」或未启用更新模块，请在 ShipHub 后台创建该应用并同步 Release 后重试。"
            )),
            current_version: current_version.to_string(),
            platform: platform.to_string(),
            arch: arch.to_string(),
            server_url: base_url,
            app_id: valid_app,
            channel: channel.as_query_str().to_string(),
            checked_at,
            has_update: false,
            force_update: false,
            min_supported_version: None,
            latest_version: None,
            tag_name: None,
            published_at: None,
            changelog: None,
            asset: None,
            download_page_url,
            request_id: None,
        });
    }

    if status_code == reqwest::StatusCode::TOO_MANY_REQUESTS
        || status_code == reqwest::StatusCode::SERVICE_UNAVAILABLE
    {
        let hint = retry_after
            .map(|s| format!("，建议 {s} 秒后重试"))
            .unwrap_or_default();
        return Err(ApiError::new(
            ErrorCode::ConnectionFailed,
            format!("ShipHub 暂时限流或预热中（HTTP {}）{hint}", status_code.as_u16()),
        ));
    }

    let body_text = resp.text().await.map_err(|e| {
        ApiError::new(
            ErrorCode::ConnectionFailed,
            format!("读取 ShipHub 响应失败: {e}"),
        )
    })?;

    let envelope: ShipHubEnvelope<ShipHubUpdateData> =
        serde_json::from_str(&body_text).map_err(|e| {
            ApiError::new(
                ErrorCode::ConnectionFailed,
                format!(
                    "ShipHub 返回了非预期响应（HTTP {}）: {e}",
                    status_code.as_u16()
                ),
            )
        })?;

    if !status_code.is_success() || envelope.code != 0 {
        return Err(ApiError::new(
            ErrorCode::ConnectionFailed,
            format!(
                "ShipHub 更新检查失败（code={}）: {}",
                envelope.code, envelope.message
            ),
        ));
    }

    let data = envelope.data.ok_or_else(|| {
        ApiError::new(
            ErrorCode::ConnectionFailed,
            "ShipHub 返回的更新数据为空",
        )
    })?;

    let asset = data.asset.map(|a| UpdateAssetDto {
        file_name: a.file_name,
        platform: a.platform,
        arch: a.arch,
        size_bytes: a.size_bytes,
        sha256: a.sha256,
        storage: a.storage,
        download_url: a.download_url,
        expires_at: a.expires_at,
    });

    let has_update = data.has_update && asset.is_some();
    let effective_channel = if data.channel.is_empty() {
        channel.as_query_str().to_string()
    } else {
        data.channel
    };

    Ok(UpdateCheckResultDto {
        status: if has_update {
            UpdateCheckStatus::UpdateAvailable
        } else {
            UpdateCheckStatus::UpToDate
        },
        message: if has_update {
            None
        } else if data.latest_version.is_empty() {
            Some("ShipHub 上暂无适用于当前平台的已发布版本。".to_string())
        } else {
            None
        },
        current_version: current_version.to_string(),
        platform: platform.to_string(),
        arch: arch.to_string(),
        server_url: base_url,
        app_id: valid_app,
        channel: effective_channel,
        checked_at,
        has_update,
        force_update: data.force_update && has_update,
        min_supported_version: if data.min_supported_version.is_empty() {
            None
        } else {
            Some(data.min_supported_version)
        },
        latest_version: if data.latest_version.is_empty() {
            None
        } else {
            Some(data.latest_version)
        },
        tag_name: if data.tag_name.is_empty() {
            None
        } else {
            Some(data.tag_name)
        },
        published_at: data.published_at.filter(|s| !s.is_empty() && !s.starts_with("0001-01-01")),
        changelog: if data.changelog.trim().is_empty() {
            None
        } else {
            Some(data.changelog)
        },
        asset,
        download_page_url,
        request_id: envelope.request_id,
    })
}

pub async fn download_verified_update<F>(
    runtime: &UpdaterRuntimeState,
    download_url: &str,
    file_name: &str,
    expected_sha256: &str,
    expected_size: u64,
    mut on_event: F,
) -> Result<UpdateDownloadResultDto, ApiError>
where
    F: FnMut(UpdateDownloadEvent),
{
    let validated_url = validate_download_url(download_url)?;
    let safe_name = sanitize_update_filename(file_name)?;
    let expected_sha = validate_sha256_hex(expected_sha256)?;
    fs::create_dir_all(runtime.updates_dir()).map_err(|e| {
        ApiError::new(
            ErrorCode::Internal,
            format!("无法创建更新缓存目录: {e}"),
        )
    })?;

    let download_id = format!("upd-{}", Uuid::new_v4());
    let final_path = runtime.updates_dir().join(&safe_name);

    // Reuse already-downloaded installer if its SHA-256 matches exactly
    if final_path.exists() {
        if let Ok(existing_sha) = compute_file_sha256(&final_path) {
            if existing_sha.eq_ignore_ascii_case(&expected_sha) {
                let size_bytes = fs::metadata(&final_path).map(|m| m.len()).unwrap_or(expected_size);
                runtime.register_verified(
                    download_id.clone(),
                    final_path.clone(),
                    expected_sha.clone(),
                );
                let path_str = final_path.to_string_lossy().into_owned();
                on_event(UpdateDownloadEvent::Completed {
                    download_id: download_id.clone(),
                    file_name: safe_name.clone(),
                    file_path: path_str.clone(),
                    sha256: expected_sha.clone(),
                    size_bytes,
                    reused_cache: true,
                });
                return Ok(UpdateDownloadResultDto {
                    download_id,
                    file_name: safe_name,
                    file_path: path_str,
                    sha256: expected_sha,
                    size_bytes,
                    reused_cache: true,
                });
            }
        }
    }

    let cancel_flag = runtime.register_cancellation(&download_id);
    let part_path = runtime
        .updates_dir()
        .join(format!(".{safe_name}.{download_id}.part"));

    let outcome = async {
        let client = reqwest::Client::builder()
            .user_agent(format!(
                "Rivet/{} ({}; {})",
                current_app_version(),
                current_platform(),
                current_arch()
            ))
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(60))
            .redirect(reqwest::redirect::Policy::limited(5))
            .build()
            .map_err(|e| {
                ApiError::new(
                    ErrorCode::Internal,
                    format!("初始化下载客户端失败: {e}"),
                )
            })?;

        let resp = client.get(validated_url).send().await.map_err(|e| {
            ApiError::new(
                ErrorCode::ConnectionFailed,
                format!("请求更新包下载失败: {e}"),
            )
        })?;

        let status = resp.status();
        if status == reqwest::StatusCode::GONE {
            return Err(ApiError::new(
                ErrorCode::ConnectionFailed,
                "ShipHub 短效下载链接已过期（410），请重新点击「检查更新」刷新链接",
            ));
        }
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS
            || status == reqwest::StatusCode::SERVICE_UNAVAILABLE
        {
            let retry_hint = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .map(|s| format!("，请 {s} 秒后重试"))
                .unwrap_or_default();
            return Err(ApiError::new(
                ErrorCode::ConnectionFailed,
                format!("下载网关繁忙或正在回源缓存（HTTP {}）{retry_hint}", status.as_u16()),
            ));
        }
        if !status.is_success() {
            return Err(ApiError::new(
                ErrorCode::ConnectionFailed,
                format!("下载安装包失败（HTTP {}）", status.as_u16()),
            ));
        }

        let total_bytes = resp.content_length().unwrap_or(expected_size);
        on_event(UpdateDownloadEvent::Started {
            download_id: download_id.clone(),
            file_name: safe_name.clone(),
            total_bytes,
        });

        let mut file = File::create(&part_path).map_err(|e| {
            ApiError::new(
                ErrorCode::Internal,
                format!("无法创建临时更新文件: {e}"),
            )
        })?;

        let mut digest = DigestContext::new(&SHA256);
        let mut downloaded: u64 = 0;
        let mut last_emit = Instant::now();
        let mut stream = resp.bytes_stream();

        while let Some(chunk_res) = stream.next().await {
            if cancel_flag.load(Ordering::SeqCst) {
                drop(file);
                let _ = fs::remove_file(&part_path);
                on_event(UpdateDownloadEvent::Cancelled {
                    download_id: download_id.clone(),
                });
                return Err(ApiError::new(
                    ErrorCode::TaskTerminal,
                    "已取消更新包下载",
                ));
            }

            let chunk = chunk_res.map_err(|e| {
                ApiError::new(
                    ErrorCode::ConnectionFailed,
                    format!("下载更新包中断: {e}"),
                )
            })?;
            file.write_all(&chunk).map_err(|e| {
                ApiError::new(
                    ErrorCode::Internal,
                    format!("写入临时更新文件失败: {e}"),
                )
            })?;
            digest.update(&chunk);
            downloaded += chunk.len() as u64;

            if last_emit.elapsed() >= Duration::from_millis(120) {
                on_event(UpdateDownloadEvent::Progress {
                    download_id: download_id.clone(),
                    downloaded_bytes: downloaded,
                    total_bytes: total_bytes.max(downloaded),
                });
                last_emit = Instant::now();
            }
        }

        file.flush().map_err(|e| {
            ApiError::new(ErrorCode::Internal, format!("刷新更新文件缓冲失败: {e}"))
        })?;
        drop(file);

        on_event(UpdateDownloadEvent::Progress {
            download_id: download_id.clone(),
            downloaded_bytes: downloaded,
            total_bytes: total_bytes.max(downloaded),
        });
        on_event(UpdateDownloadEvent::Verifying {
            download_id: download_id.clone(),
        });

        let computed_sha = hex_encode(digest.finish().as_ref());
        if !computed_sha.eq_ignore_ascii_case(&expected_sha) {
            let _ = fs::remove_file(&part_path);
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                format!(
                    "安装包 SHA-256 校验失败（期望 {}…，实际 {}…），已删除异常文件",
                    &expected_sha[..12],
                    &computed_sha[..12]
                ),
            ));
        }

        if final_path.exists() {
            let _ = fs::remove_file(&final_path);
        }
        fs::rename(&part_path, &final_path).map_err(|e| {
            ApiError::new(
                ErrorCode::Internal,
                format!("保存校验通过的安装包失败: {e}"),
            )
        })?;

        runtime.register_verified(
            download_id.clone(),
            final_path.clone(),
            computed_sha.clone(),
        );
        let path_str = final_path.to_string_lossy().into_owned();
        on_event(UpdateDownloadEvent::Completed {
            download_id: download_id.clone(),
            file_name: safe_name.clone(),
            file_path: path_str.clone(),
            sha256: computed_sha.clone(),
            size_bytes: downloaded,
            reused_cache: false,
        });

        Ok(UpdateDownloadResultDto {
            download_id: download_id.clone(),
            file_name: safe_name,
            file_path: path_str,
            sha256: computed_sha,
            size_bytes: downloaded,
            reused_cache: false,
        })
    }
    .await;

    runtime.unregister_cancellation(&download_id);
    if outcome.is_err() && part_path.exists() {
        let _ = fs::remove_file(&part_path);
    }
    outcome
}

pub fn open_os_path_or_url(target: &str) -> Result<(), ApiError> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", target])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| {
                ApiError::new(ErrorCode::Internal, format!("调用系统打开目标失败: {e}"))
            })?;
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(target)
            .spawn()
            .map_err(|e| {
                ApiError::new(ErrorCode::Internal, format!("调用系统打开目标失败: {e}"))
            })?;
        Ok(())
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map_err(|e| {
                ApiError::new(ErrorCode::Internal, format!("调用系统打开目标失败: {e}"))
            })?;
        Ok(())
    }
}
