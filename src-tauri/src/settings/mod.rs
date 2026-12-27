use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::security::capability::MAX_CAPABILITY_TTL;
use crate::storage::meta::MetaStore;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use url::Url;
use uuid::Uuid;

pub const APP_SETTINGS_KEY: &str = "app.settings";
pub const DEFAULT_SHIPHUB_SERVER_URL: &str = "https://shiphub.zabox.top";
pub const DEFAULT_SHIPHUB_APP_ID: &str = "rivet-db";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ThemePreference {
    System,
    Light,
    Dark,
}

impl Default for ThemePreference {
    fn default() -> Self {
        Self::Light
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UiDensity {
    Standard,
    Compact,
}

impl Default for UiDensity {
    fn default() -> Self {
        Self::Standard
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GridCopyFormatPref {
    Tsv,
    Csv,
    Json,
    Markdown,
    Sql,
}

impl Default for GridCopyFormatPref {
    fn default() -> Self {
        Self::Tsv
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GridDatetimeFormatPref {
    Raw,
    Local,
    Utc,
}

impl Default for GridDatetimeFormatPref {
    fn default() -> Self {
        Self::Raw
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateChannel {
    Stable,
    Beta,
}

impl Default for UpdateChannel {
    fn default() -> Self {
        Self::Stable
    }
}

impl UpdateChannel {
    pub fn as_query_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Beta => "beta",
        }
    }
}

fn default_true() -> bool {
    true
}

fn default_editor_font_size() -> u8 {
    13
}

fn default_editor_line_height() -> f32 {
    1.65
}

fn default_editor_tab_size() -> u8 {
    2
}

fn default_grid_page_size() -> u32 {
    500
}

fn default_grid_null_display() -> String {
    "NULL".to_string()
}

fn default_prod_unlock_ttl() -> u64 {
    MAX_CAPABILITY_TTL.as_secs()
}

fn default_audit_retention_days() -> u32 {
    30
}

fn default_shiphub_server_url() -> String {
    DEFAULT_SHIPHUB_SERVER_URL.to_string()
}

fn default_shiphub_app_id() -> String {
    DEFAULT_SHIPHUB_APP_ID.to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    // Appearance & General
    #[serde(default)]
    pub theme: ThemePreference,
    #[serde(default)]
    pub density: UiDensity,
    #[serde(default = "default_true")]
    pub restore_tabs_on_startup: bool,

    // SQL Editor
    #[serde(default = "default_editor_font_size")]
    pub editor_font_size: u8,
    #[serde(default = "default_editor_line_height")]
    pub editor_line_height: f32,
    #[serde(default = "default_editor_tab_size")]
    pub editor_tab_size: u8,
    #[serde(default)]
    pub editor_word_wrap: bool,
    #[serde(default = "default_true")]
    pub editor_autocomplete: bool,

    // Data Grid
    #[serde(default = "default_grid_page_size")]
    pub grid_default_page_size: u32,
    #[serde(default)]
    pub grid_default_copy_format: GridCopyFormatPref,
    #[serde(default = "default_grid_null_display")]
    pub grid_null_display: String,
    #[serde(default)]
    pub grid_datetime_format: GridDatetimeFormatPref,

    // Security & Audit
    #[serde(default = "default_prod_unlock_ttl")]
    pub prod_unlock_default_ttl_seconds: u64,
    #[serde(default = "default_audit_retention_days")]
    pub audit_retention_days: u32,
    #[serde(default = "default_true")]
    pub confirm_dangerous_sql: bool,

    // Updates (ShipHub)
    #[serde(default = "default_true")]
    pub update_auto_check: bool,
    #[serde(default)]
    pub update_channel: UpdateChannel,
    #[serde(default = "default_shiphub_server_url")]
    pub update_server_url: String,
    #[serde(default = "default_shiphub_app_id")]
    pub update_app_id: String,
    #[serde(default)]
    pub update_device_id: String,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: ThemePreference::Light,
            density: UiDensity::Standard,
            restore_tabs_on_startup: true,
            editor_font_size: default_editor_font_size(),
            editor_line_height: default_editor_line_height(),
            editor_tab_size: default_editor_tab_size(),
            editor_word_wrap: false,
            editor_autocomplete: true,
            grid_default_page_size: default_grid_page_size(),
            grid_default_copy_format: GridCopyFormatPref::Tsv,
            grid_null_display: default_grid_null_display(),
            grid_datetime_format: GridDatetimeFormatPref::Raw,
            prod_unlock_default_ttl_seconds: default_prod_unlock_ttl(),
            audit_retention_days: default_audit_retention_days(),
            confirm_dangerous_sql: true,
            update_auto_check: true,
            update_channel: UpdateChannel::Stable,
            update_server_url: default_shiphub_server_url(),
            update_app_id: default_shiphub_app_id(),
            update_device_id: String::new(),
        }
    }
}

/// Validates a ShipHub base URL:
/// - Must be valid URL with `https://` scheme, or loopback `http://127.0.0.1` / `http://localhost` / `http://[::1]` for local dev.
/// - Rejects embedded credentials (`user:pass@host`) and link-local/cloud metadata SSRF hosts.
/// - Strips trailing slashes.
pub fn validate_shiphub_server_url(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "ShipHub 服务地址不能为空",
        ));
    }
    let parsed = Url::parse(trimmed).map_err(|e| {
        ApiError::new(
            ErrorCode::InvalidRequest,
            format!("ShipHub 服务地址格式无效: {e}"),
        )
    })?;

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "ShipHub 服务地址不允许包含凭据信息",
        ));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "ShipHub 服务地址不应包含查询参数或锚点",
        ));
    }

    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if host.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "ShipHub 服务地址缺少主机名",
        ));
    }
    if host.starts_with("169.254.")
        || host == "metadata.google.internal"
        || host == "metadata"
    {
        return Err(ApiError::new(
            ErrorCode::Forbidden,
            "ShipHub 服务地址被 SSRF 防护策略拦截",
        ));
    }

    let is_loopback = matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1");
    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback => {}
        "http" => {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "远程 ShipHub 服务地址必须使用 HTTPS（仅本机回环地址允许 HTTP）",
            ));
        }
        other => {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                format!("不支持的协议 '{other}'，仅允许 HTTPS"),
            ));
        }
    }

    Ok(trimmed.to_string())
}

/// Validates ShipHub `app_id`: 1..=64 lowercase ASCII letters, digits, `-`, or `_`, starting with alnum.
pub fn validate_shiphub_app_id(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "ShipHub App ID 长度必须在 1 到 64 个字符之间",
        ));
    }
    let bytes = trimmed.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "ShipHub App ID 必须以小写字母或数字开头",
        ));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-' || *b == b'_')
    {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "ShipHub App ID 仅支持小写字母、数字、短横线 (-) 和下划线 (_)",
        ));
    }
    Ok(trimmed.to_string())
}

impl AppSettings {
    pub fn validate_and_normalize(mut self, fallback_device_id: &str) -> Result<Self, ApiError> {
        self.editor_font_size = self.editor_font_size.clamp(11, 20);
        if !self.editor_line_height.is_finite() {
            self.editor_line_height = default_editor_line_height();
        }
        self.editor_line_height = (self.editor_line_height.clamp(1.3, 2.0) * 100.0).round() / 100.0;
        self.editor_tab_size = if self.editor_tab_size >= 4 { 4 } else { 2 };

        self.grid_default_page_size = match self.grid_default_page_size {
            50 | 100 | 500 | 1000 => self.grid_default_page_size,
            _ => default_grid_page_size(),
        };

        let null_disp = self.grid_null_display.trim();
        self.grid_null_display = match null_disp {
            "NULL" | "(null)" | "∅" => null_disp.to_string(),
            _ => default_grid_null_display(),
        };

        let max_ttl = MAX_CAPABILITY_TTL.as_secs();
        self.prod_unlock_default_ttl_seconds =
            self.prod_unlock_default_ttl_seconds.clamp(60, max_ttl);
        self.audit_retention_days = self.audit_retention_days.clamp(7, 365);

        self.update_server_url = validate_shiphub_server_url(&self.update_server_url)?;
        self.update_app_id = validate_shiphub_app_id(&self.update_app_id)?;

        let trimmed_dev = self.update_device_id.trim();
        if trimmed_dev.is_empty() || trimmed_dev.len() > 128 || trimmed_dev.contains('\0') {
            self.update_device_id = if fallback_device_id.trim().is_empty() {
                format!("rivet-{}", Uuid::new_v4())
            } else {
                fallback_device_id.to_string()
            };
        } else {
            self.update_device_id = trimmed_dev.to_string();
        }

        Ok(self)
    }
}

pub struct AppSettingsStore {
    inner: Mutex<AppSettings>,
    meta: Arc<MetaStore>,
}

impl AppSettingsStore {
    pub fn load_or_init(meta: Arc<MetaStore>) -> Self {
        let mut settings = match meta.get_app_setting(APP_SETTINGS_KEY) {
            Ok(Some(raw)) => serde_json::from_str::<AppSettings>(&raw).unwrap_or_default(),
            _ => AppSettings::default(),
        };

        let needs_persist = settings.update_device_id.trim().is_empty();
        let fallback_id = format!("rivet-{}", Uuid::new_v4());
        settings = settings
            .validate_and_normalize(&fallback_id)
            .unwrap_or_else(|_| {
                let mut def = AppSettings::default();
                def.update_device_id = fallback_id;
                def
            });

        if needs_persist {
            if let Ok(raw) = serde_json::to_string(&settings) {
                let _ = meta.set_app_setting(APP_SETTINGS_KEY, &raw);
            }
        }

        Self {
            inner: Mutex::new(settings),
            meta,
        }
    }

    pub fn get(&self) -> AppSettings {
        self.inner.lock().unwrap().clone()
    }

    pub fn save(&self, incoming: AppSettings) -> Result<AppSettings, ApiError> {
        let current_device_id = self.inner.lock().unwrap().update_device_id.clone();
        let normalized = incoming.validate_and_normalize(&current_device_id)?;
        let raw = serde_json::to_string(&normalized).map_err(|e| {
            ApiError::new(
                ErrorCode::Internal,
                format!("failed to serialize app settings: {e}"),
            )
        })?;
        self.meta
            .set_app_setting(APP_SETTINGS_KEY, &raw)
            .map_err(ApiError::from)?;
        *self.inner.lock().unwrap() = normalized.clone();
        Ok(normalized)
    }

    /// Resets preferences to defaults while preserving the persistent `update_device_id`
    /// so ShipHub beta whitelist / rollout identity remains stable.
    pub fn reset(&self) -> Result<AppSettings, ApiError> {
        let current_device_id = self.inner.lock().unwrap().update_device_id.clone();
        let mut defaults = AppSettings::default();
        defaults.update_device_id = current_device_id;
        self.save(defaults)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsInfoDto {
    pub app_version: String,
    pub os: String,
    pub arch: String,
    pub data_dir: String,
    pub meta_db_path: String,
    pub meta_db_bytes: u64,
    pub export_dir: String,
    pub updates_dir: String,
    pub connection_count: usize,
    pub saved_query_count: usize,
    pub query_history_count: usize,
    pub audit_record_count: usize,
    pub audit_retention_days: i64,
}
