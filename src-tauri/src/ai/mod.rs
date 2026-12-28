use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::commands::mutation::quote_ident_for_engine;
use crate::drivers::{EngineKind, SchemaSnapshot, TableMeta};
use crate::security::audit::redact_log_message;
use crate::security::keyring::{CredentialKind, CredentialRef, CredentialStore, SecretBytes};
use crate::security::sql_guard::{
    DefaultSqlGuard, SqlDialect, SqlExecutionMode, SqlGuard, SqlGuardError, SqlGuardRequest,
};
use crate::storage::meta::MetaStore;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use url::Url;
use uuid::Uuid;

pub const AI_API_KEY_CREDENTIAL_ID: &str = "default";
const AI_CONFIG_SETTING_KEY_V1: &str = "ai.config";
const AI_CONFIG_SETTING_KEY_V2: &str = "ai.config.v2";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AiProvider {
    LocalOffline,
    Ollama,
    OpenAiCompatible,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[derive(Default)]
pub enum AiInlineCompletionMode {
    Off,
    #[default]
    Manual,
    Auto,
}

fn default_timeout_seconds() -> u64 {
    30
}

fn default_temperature() -> f32 {
    0.1
}

fn default_profile_id() -> String {
    AI_API_KEY_CREDENTIAL_ID.to_string()
}

fn default_profile_name() -> String {
    "默认模型".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProfileConfig {
    #[serde(default = "default_profile_id")]
    pub id: String,
    #[serde(default = "default_profile_name")]
    pub name: String,
    pub provider: AiProvider,
    pub endpoint_url: String,
    pub model: String,
    #[serde(default)]
    pub allow_insecure_tls: bool,
    #[serde(default)]
    pub allow_private_http: bool,
    #[serde(default = "default_timeout_seconds")]
    pub timeout_seconds: u64,
    #[serde(default = "default_temperature")]
    pub temperature: f32,
}

impl Default for AiProfileConfig {
    fn default() -> Self {
        Self {
            id: AI_API_KEY_CREDENTIAL_ID.to_string(),
            name: "离线 Schema 引擎".to_string(),
            provider: AiProvider::LocalOffline,
            endpoint_url: "http://127.0.0.1:11434".to_string(),
            model: "qwen2.5-coder:7b".to_string(),
            allow_insecure_tls: false,
            allow_private_http: false,
            timeout_seconds: default_timeout_seconds(),
            temperature: default_temperature(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProfileView {
    pub id: String,
    pub name: String,
    pub provider: AiProvider,
    pub endpoint_url: String,
    pub model: String,
    pub allow_insecure_tls: bool,
    pub allow_private_http: bool,
    pub timeout_seconds: u64,
    pub temperature: f32,
    pub has_api_key: bool,
    pub credential_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConfigView {
    pub enabled: bool,
    pub provider: AiProvider,
    pub endpoint_url: String,
    pub model: String,
    /// Enforced default: ONLY schema metadata (tables/columns/PK/FK) may enter prompts; ZERO row data.
    pub schema_only: bool,
    pub has_api_key: bool,
    pub credential_ref: Option<String>,
    pub allow_insecure_tls: bool,
    pub allow_private_http: bool,
    pub timeout_seconds: u64,
    pub temperature: f32,
    pub inline_completion_mode: AiInlineCompletionMode,
    pub active_profile_id: String,
    pub profiles: Vec<AiProfileView>,
}

impl Default for AiConfigView {
    fn default() -> Self {
        let p = AiProfileConfig::default();
        Self {
            enabled: true,
            provider: p.provider,
            endpoint_url: p.endpoint_url.clone(),
            model: p.model.clone(),
            schema_only: true,
            has_api_key: false,
            credential_ref: None,
            allow_insecure_tls: p.allow_insecure_tls,
            allow_private_http: p.allow_private_http,
            timeout_seconds: p.timeout_seconds,
            temperature: p.temperature,
            inline_completion_mode: AiInlineCompletionMode::Manual,
            active_profile_id: p.id.clone(),
            profiles: vec![AiProfileView {
                id: p.id,
                name: p.name,
                provider: p.provider,
                endpoint_url: p.endpoint_url,
                model: p.model,
                allow_insecure_tls: p.allow_insecure_tls,
                allow_private_http: p.allow_private_http,
                timeout_seconds: p.timeout_seconds,
                temperature: p.temperature,
                has_api_key: false,
                credential_ref: None,
            }],
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConfigSaveRequest {
    pub enabled: bool,
    pub provider: AiProvider,
    pub endpoint_url: String,
    pub model: String,
    /// Optional raw API key — stored ONLY in OS Keyring (`keyring://ai-api-key/<profile_id>`), never in meta DB or frontend storage.
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub clear_api_key: bool,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub profile_name: Option<String>,
    #[serde(default)]
    pub allow_insecure_tls: Option<bool>,
    #[serde(default)]
    pub allow_private_http: Option<bool>,
    #[serde(default)]
    pub timeout_seconds: Option<u64>,
    #[serde(default)]
    pub temperature: Option<f32>,
    #[serde(default)]
    pub inline_completion_mode: Option<AiInlineCompletionMode>,
}

impl Default for AiConfigSaveRequest {
    fn default() -> Self {
        Self {
            enabled: true,
            provider: AiProvider::LocalOffline,
            endpoint_url: "http://127.0.0.1:11434".to_string(),
            model: "qwen2.5-coder:7b".to_string(),
            api_key: None,
            clear_api_key: false,
            profile_id: None,
            profile_name: None,
            allow_insecure_tls: None,
            allow_private_http: None,
            timeout_seconds: None,
            temperature: None,
            inline_completion_mode: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProfileSelectRequest {
    pub profile_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProfileDeleteRequest {
    pub profile_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConnectionProbeRequest {
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub provider: Option<AiProvider>,
    #[serde(default)]
    pub endpoint_url: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub allow_insecure_tls: Option<bool>,
    #[serde(default)]
    pub allow_private_http: Option<bool>,
    #[serde(default)]
    pub timeout_seconds: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTestConnectionResponse {
    pub ok: bool,
    pub provider: AiProvider,
    pub endpoint_host: String,
    pub latency_ms: u64,
    pub status_code: Option<u16>,
    pub message: String,
    pub models: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiListModelsResponse {
    pub provider: AiProvider,
    pub endpoint_host: String,
    pub latency_ms: u64,
    pub models: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptAuditSummary {
    pub provider: AiProvider,
    pub endpoint_host: String,
    pub schema_only: bool,
    pub included_tables: Vec<String>,
    pub total_columns: usize,
    pub redacted_user_input: bool,
    pub prompt_preview: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AiSqlGuardVerdict {
    ReadOnlySafe,
    WriteRequiresUnlock,
    DangerousBlocked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiGenerateSqlResponse {
    pub generated_sql: String,
    pub explanation: String,
    pub guard_verdict: AiSqlGuardVerdict,
    pub guard_warnings: Vec<String>,
    pub prompt_audit: PromptAuditSummary,
    pub provider_used: AiProvider,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiInlineCompleteResponse {
    pub completion_text: String,
    pub guard_verdict: AiSqlGuardVerdict,
    pub guard_warnings: Vec<String>,
    pub latency_ms: u64,
    pub provider_used: AiProvider,
    pub model_used: String,
    pub included_tables: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyPersistedAiConfigV1 {
    enabled: bool,
    provider: AiProvider,
    endpoint_url: String,
    model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedAiStoreState {
    enabled: bool,
    #[serde(default)]
    inline_completion_mode: AiInlineCompletionMode,
    #[serde(default = "default_profile_id")]
    active_profile_id: String,
    profiles: Vec<AiProfileConfig>,
}

impl Default for PersistedAiStoreState {
    fn default() -> Self {
        Self {
            enabled: true,
            inline_completion_mode: AiInlineCompletionMode::Manual,
            active_profile_id: AI_API_KEY_CREDENTIAL_ID.to_string(),
            profiles: vec![AiProfileConfig::default()],
        }
    }
}

impl PersistedAiStoreState {
    fn active_profile(&self) -> &AiProfileConfig {
        self.profiles
            .iter()
            .find(|p| p.id == self.active_profile_id)
            .or_else(|| self.profiles.first())
            .expect("AI store always has at least one profile")
    }
}

/// Thread-safe runtime store for AI settings & multi-profile configurations.
/// Holds ZERO raw API keys in memory or disk; API keys live strictly in OS Keyring via `CredentialStore`.
pub struct AiConfigStore {
    inner: Mutex<PersistedAiStoreState>,
    meta: Option<Arc<MetaStore>>,
}

impl Default for AiConfigStore {
    fn default() -> Self {
        Self::new()
    }
}

fn sanitize_profile_id(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "AI 配置 ID 长度必须在 1..=64 个字符之间",
        ));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "AI 配置 ID 仅允许字母、数字、短横线和下划线",
        ));
    }
    Ok(trimmed.to_string())
}

fn build_profile_view(p: &AiProfileConfig, credentials: &dyn CredentialStore) -> AiProfileView {
    let cref = CredentialRef::new(CredentialKind::AiApiKey, &p.id).ok();
    let has_key = cref
        .as_ref()
        .and_then(|r| credentials.get(CredentialKind::AiApiKey, r).ok())
        .is_some();
    AiProfileView {
        id: p.id.clone(),
        name: p.name.clone(),
        provider: p.provider,
        endpoint_url: p.endpoint_url.clone(),
        model: p.model.clone(),
        allow_insecure_tls: p.allow_insecure_tls,
        allow_private_http: p.allow_private_http,
        timeout_seconds: p.timeout_seconds,
        temperature: p.temperature,
        has_api_key: has_key,
        credential_ref: if has_key { cref.map(|r| r.0) } else { None },
    }
}

impl AiConfigStore {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(PersistedAiStoreState::default()),
            meta: None,
        }
    }

    pub fn new_persistent(meta: Arc<MetaStore>) -> Self {
        let mut state = PersistedAiStoreState::default();

        if let Ok(Some(raw_v2)) = meta.get_app_setting(AI_CONFIG_SETTING_KEY_V2) {
            if let Ok(mut parsed) = serde_json::from_str::<PersistedAiStoreState>(&raw_v2) {
                parsed.profiles.retain(|p| {
                    !p.id.trim().is_empty()
                        && !p.model.trim().is_empty()
                        && validate_ai_endpoint_with_options(
                            p.provider,
                            &p.endpoint_url,
                            p.allow_private_http,
                        )
                        .is_ok()
                });
                if !parsed.profiles.is_empty() {
                    if !parsed
                        .profiles
                        .iter()
                        .any(|p| p.id == parsed.active_profile_id)
                    {
                        parsed.active_profile_id = parsed.profiles[0].id.clone();
                    }
                    state = parsed;
                }
            }
        } else if let Ok(Some(raw_v1)) = meta.get_app_setting(AI_CONFIG_SETTING_KEY_V1) {
            if let Ok(v1) = serde_json::from_str::<LegacyPersistedAiConfigV1>(&raw_v1) {
                if validate_ai_endpoint(v1.provider, &v1.endpoint_url).is_ok()
                    && !v1.model.trim().is_empty()
                {
                    state.enabled = v1.enabled;
                    state.profiles = vec![AiProfileConfig {
                        id: AI_API_KEY_CREDENTIAL_ID.to_string(),
                        name: match v1.provider {
                            AiProvider::LocalOffline => "离线 Schema 引擎".to_string(),
                            AiProvider::Ollama => "本地 Ollama".to_string(),
                            AiProvider::OpenAiCompatible => "自定义 OpenAI 兼容模型".to_string(),
                        },
                        provider: v1.provider,
                        endpoint_url: v1.endpoint_url,
                        model: v1.model,
                        ..Default::default()
                    }];
                    state.active_profile_id = AI_API_KEY_CREDENTIAL_ID.to_string();
                }
            }
        }

        Self {
            inner: Mutex::new(state),
            meta: Some(meta),
        }
    }

    fn persist_state(&self, state: &PersistedAiStoreState) -> Result<(), ApiError> {
        if let Some(meta) = &self.meta {
            let raw = serde_json::to_string(state).map_err(|e| {
                ApiError::new(
                    ErrorCode::Internal,
                    format!("failed to serialize AI config: {e}"),
                )
            })?;
            meta.set_app_setting(AI_CONFIG_SETTING_KEY_V2, &raw)
                .map_err(ApiError::from)?;
        }
        Ok(())
    }

    pub fn get_view(&self, credentials: &dyn CredentialStore) -> AiConfigView {
        let state = self.inner.lock().unwrap().clone();
        let active = state.active_profile().clone();
        let active_view = build_profile_view(&active, credentials);
        let profiles: Vec<AiProfileView> = state
            .profiles
            .iter()
            .map(|p| build_profile_view(p, credentials))
            .collect();

        AiConfigView {
            enabled: state.enabled,
            provider: active_view.provider,
            endpoint_url: active_view.endpoint_url,
            model: active_view.model,
            schema_only: true,
            has_api_key: active_view.has_api_key,
            credential_ref: active_view.credential_ref,
            allow_insecure_tls: active_view.allow_insecure_tls,
            allow_private_http: active_view.allow_private_http,
            timeout_seconds: active_view.timeout_seconds,
            temperature: active_view.temperature,
            inline_completion_mode: state.inline_completion_mode,
            active_profile_id: state.active_profile_id,
            profiles,
        }
    }

    pub fn save_config(
        &self,
        credentials: &dyn CredentialStore,
        req: AiConfigSaveRequest,
    ) -> Result<AiConfigView, ApiError> {
        let endpoint = req.endpoint_url.trim().to_string();
        let model = req.model.trim().to_string();
        if model.is_empty() || model.len() > 128 {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "AI 模型名称长度必须在 1..=128 个字符之间",
            ));
        }

        let mut next_state = self.inner.lock().unwrap().clone();
        let target_id = match req.profile_id.as_deref().map(str::trim) {
            Some(id) if !id.is_empty() => sanitize_profile_id(id)?,
            Some(_) => format!("profile-{}", &Uuid::new_v4().simple().to_string()[..8]),
            None => next_state.active_profile_id.clone(),
        };

        let existing = next_state
            .profiles
            .iter()
            .find(|p| p.id == target_id)
            .cloned();
        let allow_insecure_tls = req
            .allow_insecure_tls
            .or_else(|| existing.as_ref().map(|e| e.allow_insecure_tls))
            .unwrap_or(false);
        let allow_private_http = req
            .allow_private_http
            .or_else(|| existing.as_ref().map(|e| e.allow_private_http))
            .unwrap_or(false);
        let timeout_seconds = req
            .timeout_seconds
            .or_else(|| existing.as_ref().map(|e| e.timeout_seconds))
            .unwrap_or_else(default_timeout_seconds)
            .clamp(5, 180);
        let raw_temp = req
            .temperature
            .or_else(|| existing.as_ref().map(|e| e.temperature))
            .unwrap_or_else(default_temperature);
        let temperature = if raw_temp.is_finite() {
            (raw_temp.clamp(0.0, 1.5) * 100.0).round() / 100.0
        } else {
            default_temperature()
        };

        let _host = validate_ai_endpoint_with_options(req.provider, &endpoint, allow_private_http)?;

        let cref =
            CredentialRef::new(CredentialKind::AiApiKey, &target_id).map_err(ApiError::from)?;

        if req.clear_api_key {
            let _ = credentials.delete(CredentialKind::AiApiKey, &cref);
        } else if let Some(raw_key) = req.api_key {
            let trimmed = raw_key.trim();
            if !trimmed.is_empty() {
                credentials
                    .put(
                        CredentialKind::AiApiKey,
                        &cref,
                        SecretBytes::from_utf8(trimmed.to_string()),
                    )
                    .map_err(ApiError::from)?;
            }
        }

        let name = req
            .profile_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| existing.as_ref().map(|e| e.name.clone()))
            .unwrap_or_else(|| match req.provider {
                AiProvider::LocalOffline => "离线 Schema 引擎".to_string(),
                AiProvider::Ollama => format!("Ollama · {model}"),
                AiProvider::OpenAiCompatible => model.clone(),
            });

        let updated_profile = AiProfileConfig {
            id: target_id.clone(),
            name,
            provider: req.provider,
            endpoint_url: endpoint,
            model,
            allow_insecure_tls,
            allow_private_http,
            timeout_seconds,
            temperature,
        };

        if let Some(slot) = next_state.profiles.iter_mut().find(|p| p.id == target_id) {
            *slot = updated_profile;
        } else {
            next_state.profiles.push(updated_profile);
        }

        next_state.enabled = req.enabled;
        next_state.active_profile_id = target_id;
        if let Some(mode) = req.inline_completion_mode {
            next_state.inline_completion_mode = mode;
        }

        self.persist_state(&next_state)?;
        *self.inner.lock().unwrap() = next_state;

        Ok(self.get_view(credentials))
    }

    pub fn select_profile(
        &self,
        credentials: &dyn CredentialStore,
        profile_id: &str,
    ) -> Result<AiConfigView, ApiError> {
        let mut next_state = self.inner.lock().unwrap().clone();
        if !next_state.profiles.iter().any(|p| p.id == profile_id) {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                format!("未找到 AI 模型配置 '{profile_id}'"),
            ));
        }
        next_state.active_profile_id = profile_id.to_string();
        self.persist_state(&next_state)?;
        *self.inner.lock().unwrap() = next_state;
        Ok(self.get_view(credentials))
    }

    pub fn delete_profile(
        &self,
        credentials: &dyn CredentialStore,
        profile_id: &str,
    ) -> Result<AiConfigView, ApiError> {
        let mut next_state = self.inner.lock().unwrap().clone();
        if next_state.profiles.len() <= 1 {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "至少需要保留一个 AI 模型配置",
            ));
        }
        let before = next_state.profiles.len();
        next_state.profiles.retain(|p| p.id != profile_id);
        if next_state.profiles.len() == before {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                format!("未找到 AI 模型配置 '{profile_id}'"),
            ));
        }
        if next_state.active_profile_id == profile_id {
            next_state.active_profile_id = next_state.profiles[0].id.clone();
        }
        if let Ok(cref) = CredentialRef::new(CredentialKind::AiApiKey, profile_id) {
            let _ = credentials.delete(CredentialKind::AiApiKey, &cref);
        }
        self.persist_state(&next_state)?;
        *self.inner.lock().unwrap() = next_state;
        Ok(self.get_view(credentials))
    }
}

/// Strict default endpoint allowlisting & SSRF protection (used by existing security invariants).
pub fn validate_ai_endpoint(provider: AiProvider, endpoint: &str) -> Result<String, ApiError> {
    validate_ai_endpoint_with_options(provider, endpoint, false)
}

/// Endpoint allowlisting & SSRF protection with optional opt-in for private/LAN HTTP gateways:
/// - `LocalOffline`: no network access.
/// - Cloud metadata / link-local (`169.254.*`, `metadata.google.internal`) ALWAYS blocked.
/// - Embedded credentials (`user:pass@host`) ALWAYS blocked.
/// - `Ollama`: loopback (`127.0.0.1`, `localhost`, `[::1]`) by default, or HTTPS / private HTTP when `allow_private_http` is enabled.
/// - `OpenAiCompatible`: HTTPS by default, or HTTP when `allow_private_http` is explicitly opted in (or loopback).
pub fn validate_ai_endpoint_with_options(
    provider: AiProvider,
    endpoint: &str,
    allow_private_http: bool,
) -> Result<String, ApiError> {
    if provider == AiProvider::LocalOffline {
        return Ok("local-offline".to_string());
    }
    let trimmed = endpoint.trim();
    if trimmed.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "AI Endpoint URL 不能为空",
        ));
    }

    let parsed = Url::parse(trimmed).map_err(|e| {
        ApiError::new(
            ErrorCode::InvalidRequest,
            format!("AI Endpoint URL 格式无效: {e}"),
        )
    })?;

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "AI Endpoint URL 不允许在地址中嵌入凭据",
        ));
    }

    let host_only = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if host_only.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "AI Endpoint URL 缺少主机名",
        ));
    }

    // Block cloud metadata / link-local SSRF targets unconditionally
    if host_only.starts_with("169.254.")
        || host_only == "metadata.google.internal"
        || host_only == "metadata"
    {
        return Err(ApiError::new(
            ErrorCode::Forbidden,
            "AI Endpoint 主机被 SSRF 防护策略拦截",
        ));
    }

    let is_https = parsed.scheme() == "https";
    let is_http = parsed.scheme() == "http";
    if !is_https && !is_http {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "AI Endpoint URL 必须以 https:// 或 http:// 开头",
        ));
    }

    let is_loopback = matches!(
        host_only.as_str(),
        "127.0.0.1" | "localhost" | "[::1]" | "::1"
    );

    match provider {
        AiProvider::Ollama => {
            if !is_loopback && !is_https && !allow_private_http {
                return Err(ApiError::new(
                    ErrorCode::Forbidden,
                    "Ollama 默认仅允许本机回环地址（127.0.0.1 / localhost）；若访问局域网 Ollama，请开启「允许私有/局域网 HTTP」",
                ));
            }
        }
        AiProvider::OpenAiCompatible => {
            if !is_https && !(allow_private_http || is_loopback) {
                return Err(ApiError::new(
                    ErrorCode::Forbidden,
                    "远程 OpenAI 兼容端点默认要求 HTTPS；若自建网关使用 HTTP，请显式开启「允许私有/局域网 HTTP」",
                ));
            }
        }
        AiProvider::LocalOffline => {}
    }

    Ok(host_only)
}

/// Strips `<think>...</think>` reasoning tags (Qwen/DeepSeek-R1) and Markdown ```sql fences,
/// returning clean SQL text.
pub fn extract_clean_sql_from_llm_output(raw: &str) -> String {
    let mut text = raw.trim().to_string();

    // Strip <think>...</think> blocks emitted by reasoning models (e.g. DeepSeek-R1, Qwen thinking)
    while let Some(start) = text.find("<think>") {
        if let Some(end_rel) = text[start..].find("</think>") {
            let end = start + end_rel + "</think>".len();
            text.replace_range(start..end, "");
        } else {
            // Unclosed think tag: strip from <think> to end
            text.truncate(start);
            break;
        }
    }
    text = text.trim().to_string();

    // Prefer content inside ```sql ... ``` or ``` ... ``` fence if present
    if let Some(fence_start) = text.find("```") {
        let after_start = &text[fence_start + 3..];
        let body_start = after_start.find('\n').map(|i| i + 1).unwrap_or(0);
        let body = &after_start[body_start..];
        if let Some(fence_end) = body.find("```") {
            return body[..fence_end].trim().to_string();
        }
    }

    text.trim().to_string()
}

/// Strips `<think>...</think>` and code fences for inline completion while preserving leading spaces if needed.
pub fn extract_clean_inline_completion(raw: &str) -> String {
    let mut text = raw.to_string();
    while let Some(start) = text.find("<think>") {
        if let Some(end_rel) = text[start..].find("</think>") {
            let end = start + end_rel + "</think>".len();
            text.replace_range(start..end, "");
        } else {
            text.truncate(start);
            break;
        }
    }
    let trimmed_start = text.trim_start_matches(['\r', '\n']);
    if let Some(fence_start) = trimmed_start.find("```") {
        let after_start = &trimmed_start[fence_start + 3..];
        let body_start = after_start.find('\n').map(|i| i + 1).unwrap_or(0);
        let body = &after_start[body_start..];
        if let Some(fence_end) = body.find("```") {
            return body[..fence_end].trim_end().to_string();
        }
    }
    trimmed_start.trim_end().to_string()
}

pub fn build_openai_chat_url(endpoint: &str) -> String {
    let trimmed = endpoint.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/chat/completions")
    }
}

pub fn build_openai_models_url(endpoint: &str) -> String {
    let trimmed = endpoint.trim().trim_end_matches('/');
    if let Some(prefix) = trimmed.strip_suffix("/chat/completions") {
        format!("{prefix}/models")
    } else if trimmed.ends_with("/models") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/models")
    }
}

fn build_ai_http_client(
    timeout_seconds: u64,
    allow_insecure_tls: bool,
) -> Result<reqwest::Client, ApiError> {
    let mut builder = reqwest::Client::builder()
        .user_agent(format!("RivetDB/{}", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(timeout_seconds.clamp(5, 180)));
    if allow_insecure_tls {
        builder = builder.danger_accept_invalid_certs(true);
    }
    builder.build().map_err(|e| {
        ApiError::new(
            ErrorCode::Internal,
            format!("初始化 AI HTTP 客户端失败: {e}"),
        )
    })
}

fn format_reqwest_error(err: &reqwest::Error, endpoint: &str, allow_insecure_tls: bool) -> String {
    let raw = err.to_string();
    let lower = raw.to_ascii_lowercase();
    if err.is_timeout() {
        return format!("请求 AI 服务超时（{endpoint}），请检查网络连通性或适当增大超时时间");
    }
    if !allow_insecure_tls
        && (lower.contains("certificate")
            || lower.contains("tls")
            || lower.contains("invalidpeer")
            || lower.contains("unknownissuer")
            || lower.contains("badcertificate"))
    {
        return format!(
            "HTTPS TLS 证书校验失败（{endpoint}）：若使用自建 IP/自签证书网关，请在 AI 设置中开启「允许自签 TLS 证书」后重试（原始错误：{raw}）"
        );
    }
    format!("连接 AI 服务失败（{endpoint}）: {raw}")
}

/// Calls a real OpenAI-compatible `/chat/completions` endpoint via `reqwest` (rustls).
#[allow(clippy::too_many_arguments)]
pub async fn call_openai_compatible_chat(
    endpoint_url: &str,
    model: &str,
    api_key: &str,
    system_prompt: &str,
    user_prompt: &str,
    temperature: f32,
    timeout_seconds: u64,
    allow_insecure_tls: bool,
    max_tokens: Option<u32>,
) -> Result<String, ApiError> {
    let url = build_openai_chat_url(endpoint_url);
    let client = build_ai_http_client(timeout_seconds, allow_insecure_tls)?;

    let mut payload = serde_json::json!({
        "model": model,
        "temperature": temperature,
        "stream": false,
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": user_prompt }
        ]
    });
    if let Some(mt) = max_tokens {
        payload["max_tokens"] = serde_json::json!(mt);
    }

    let mut req = client.post(&url).json(&payload);
    if !api_key.trim().is_empty() {
        req = req.bearer_auth(api_key.trim());
    }

    let resp = req.send().await.map_err(|e| {
        ApiError::new(
            ErrorCode::ConnectionFailed,
            format_reqwest_error(&e, &url, allow_insecure_tls),
        )
    })?;

    let status = resp.status();
    let body_text = resp.text().await.map_err(|e| {
        ApiError::new(
            ErrorCode::ConnectionFailed,
            format!("读取 AI 响应体失败: {e}"),
        )
    })?;

    if !status.is_success() {
        let preview: String = body_text.chars().take(240).collect();
        let hint = match status.as_u16() {
            401 | 403 => "（请检查 API Key 是否正确或已过期）",
            404 => "（请检查 Endpoint URL 是否包含 /v1 以及模型名称是否存在）",
            429 => "（请求过于频繁或额度不足，请稍后重试）",
            _ => "",
        };
        return Err(ApiError::new(
            ErrorCode::ConnectionFailed,
            format!("AI 接口返回 HTTP {}{hint}: {preview}", status.as_u16()),
        ));
    }

    let parsed: serde_json::Value = serde_json::from_str(&body_text).map_err(|e| {
        ApiError::new(
            ErrorCode::ConnectionFailed,
            format!("解析 AI JSON 响应失败: {e}"),
        )
    })?;

    let content = parsed
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .or_else(|| parsed.pointer("/choices/0/text").and_then(|v| v.as_str()))
        .ok_or_else(|| {
            ApiError::new(
                ErrorCode::ConnectionFailed,
                "AI 响应中缺少 choices[0].message.content 内容",
            )
        })?;

    Ok(content.to_string())
}

/// Calls Ollama `/api/chat` via `reqwest` (supports loopback, LAN opt-in, chunked responses, HTTPS).
pub async fn call_local_ollama_chat(
    endpoint_url: &str,
    model: &str,
    prompt: &str,
) -> Result<String, ApiError> {
    call_ollama_chat_with_options(
        endpoint_url,
        model,
        "You are a SQL assistant. Output ONLY one raw SQL query without markdown fences.",
        prompt,
        0.1,
        30,
        false,
    )
    .await
    .map(|raw| extract_clean_sql_from_llm_output(&raw))
}

pub async fn call_ollama_chat_with_options(
    endpoint_url: &str,
    model: &str,
    system_prompt: &str,
    user_prompt: &str,
    temperature: f32,
    timeout_seconds: u64,
    allow_insecure_tls: bool,
) -> Result<String, ApiError> {
    let base = endpoint_url.trim().trim_end_matches('/');
    let url = if base.ends_with("/api/chat") {
        base.to_string()
    } else {
        format!("{base}/api/chat")
    };
    let client = build_ai_http_client(timeout_seconds, allow_insecure_tls)?;

    let payload = serde_json::json!({
        "model": model,
        "stream": false,
        "options": {
            "temperature": temperature
        },
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": user_prompt }
        ]
    });

    let resp = client.post(&url).json(&payload).send().await.map_err(|e| {
        ApiError::new(
            ErrorCode::ConnectionFailed,
            format_reqwest_error(&e, &url, allow_insecure_tls),
        )
    })?;

    let status = resp.status();
    let body_text = resp.text().await.map_err(|e| {
        ApiError::new(
            ErrorCode::ConnectionFailed,
            format!("读取 Ollama 响应失败: {e}"),
        )
    })?;

    if !status.is_success() {
        let preview: String = body_text.chars().take(240).collect();
        return Err(ApiError::new(
            ErrorCode::ConnectionFailed,
            format!("Ollama 返回 HTTP {}: {preview}", status.as_u16()),
        ));
    }

    let parsed: serde_json::Value = serde_json::from_str(&body_text).map_err(|e| {
        ApiError::new(
            ErrorCode::ConnectionFailed,
            format!("解析 Ollama JSON 响应失败: {e}"),
        )
    })?;

    let content = parsed
        .pointer("/message/content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            ApiError::new(
                ErrorCode::ConnectionFailed,
                "Ollama 响应中缺少 message.content 字段",
            )
        })?;

    Ok(content.to_string())
}

pub async fn fetch_provider_models(
    provider: AiProvider,
    endpoint_url: &str,
    api_key: Option<&str>,
    timeout_seconds: u64,
    allow_insecure_tls: bool,
    allow_private_http: bool,
) -> Result<AiListModelsResponse, ApiError> {
    let host = validate_ai_endpoint_with_options(provider, endpoint_url, allow_private_http)?;
    let started = Instant::now();

    if provider == AiProvider::LocalOffline {
        return Ok(AiListModelsResponse {
            provider,
            endpoint_host: host,
            latency_ms: 0,
            models: vec!["offline-schema-synthesizer".to_string()],
        });
    }

    let client = build_ai_http_client(timeout_seconds.min(20), allow_insecure_tls)?;
    let url = match provider {
        AiProvider::Ollama => format!("{}/api/tags", endpoint_url.trim().trim_end_matches('/')),
        AiProvider::OpenAiCompatible => build_openai_models_url(endpoint_url),
        AiProvider::LocalOffline => unreachable!(),
    };

    let mut req = client.get(&url);
    if provider == AiProvider::OpenAiCompatible {
        if let Some(k) = api_key.filter(|s| !s.trim().is_empty()) {
            req = req.bearer_auth(k.trim());
        }
    }

    let resp = req.send().await.map_err(|e| {
        ApiError::new(
            ErrorCode::ConnectionFailed,
            format_reqwest_error(&e, &url, allow_insecure_tls),
        )
    })?;
    let status = resp.status();
    let body_text = resp.text().await.map_err(|e| {
        ApiError::new(
            ErrorCode::ConnectionFailed,
            format!("读取模型列表响应失败: {e}"),
        )
    })?;

    if !status.is_success() {
        let preview: String = body_text.chars().take(200).collect();
        return Err(ApiError::new(
            ErrorCode::ConnectionFailed,
            format!("拉取模型列表失败（HTTP {}）: {preview}", status.as_u16()),
        ));
    }

    let parsed: serde_json::Value = serde_json::from_str(&body_text).map_err(|e| {
        ApiError::new(
            ErrorCode::ConnectionFailed,
            format!("解析模型列表 JSON 失败: {e}"),
        )
    })?;

    let mut models: Vec<String> = match provider {
        AiProvider::Ollama => parsed
            .get("models")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        item.get("name")
                            .and_then(|n| n.as_str())
                            .map(str::to_string)
                    })
                    .collect()
            })
            .unwrap_or_default(),
        AiProvider::OpenAiCompatible => parsed
            .get("data")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| item.get("id").and_then(|n| n.as_str()).map(str::to_string))
                    .collect()
            })
            .unwrap_or_default(),
        AiProvider::LocalOffline => vec![],
    };

    models.sort();
    models.dedup();

    Ok(AiListModelsResponse {
        provider,
        endpoint_host: host,
        latency_ms: started.elapsed().as_millis() as u64,
        models,
    })
}

pub async fn probe_ai_connection(
    provider: AiProvider,
    endpoint_url: &str,
    model: &str,
    api_key: Option<&str>,
    timeout_seconds: u64,
    allow_insecure_tls: bool,
    allow_private_http: bool,
) -> Result<AiTestConnectionResponse, ApiError> {
    let host = validate_ai_endpoint_with_options(provider, endpoint_url, allow_private_http)?;
    let started = Instant::now();

    if provider == AiProvider::LocalOffline {
        return Ok(AiTestConnectionResponse {
            ok: true,
            provider,
            endpoint_host: host,
            latency_ms: 0,
            status_code: Some(200),
            message: "本地离线 Schema 引擎就绪（零网络请求）".to_string(),
            models: vec!["offline-schema-synthesizer".to_string()],
        });
    }

    // Try listing models first (fast, zero token cost)
    match fetch_provider_models(
        provider,
        endpoint_url,
        api_key,
        timeout_seconds.min(15),
        allow_insecure_tls,
        allow_private_http,
    )
    .await
    {
        Ok(list) => {
            let model_found = !model.trim().is_empty()
                && list
                    .models
                    .iter()
                    .any(|m| m.eq_ignore_ascii_case(model.trim()));
            let detail = if list.models.is_empty() {
                "连接成功（服务端未返回模型列表，请确认模型名准确）".to_string()
            } else if model_found {
                format!(
                    "连接成功！共发现 {} 个可用模型，已匹配当前模型「{}」",
                    list.models.len(),
                    model.trim()
                )
            } else {
                format!(
                    "连接成功！共发现 {} 个可用模型（列表中未精确匹配「{}」，可点击下拉切换）",
                    list.models.len(),
                    model.trim()
                )
            };
            Ok(AiTestConnectionResponse {
                ok: true,
                provider,
                endpoint_host: host,
                latency_ms: started.elapsed().as_millis() as u64,
                status_code: Some(200),
                message: detail,
                models: list.models,
            })
        }
        Err(list_err) => {
            // Some custom OpenAI gateways disable GET /models; fallback to minimal chat probe
            if provider == AiProvider::OpenAiCompatible {
                let key = api_key.unwrap_or("");
                if !key.trim().is_empty()
                    && !model.trim().is_empty()
                    && call_openai_compatible_chat(
                        endpoint_url,
                        model.trim(),
                        key,
                        "Reply with OK only.",
                        "ping",
                        0.0,
                        timeout_seconds.min(20),
                        allow_insecure_tls,
                        Some(4),
                    )
                    .await
                    .is_ok()
                {
                    return Ok(AiTestConnectionResponse {
                        ok: true,
                        provider,
                        endpoint_host: host,
                        latency_ms: started.elapsed().as_millis() as u64,
                        status_code: Some(200),
                        message: format!(
                            "连接成功！模型「{}」对话探针响应正常（/models 未开放）",
                            model.trim()
                        ),
                        models: vec![],
                    });
                }
            }
            Ok(AiTestConnectionResponse {
                ok: false,
                provider,
                endpoint_host: host,
                latency_ms: started.elapsed().as_millis() as u64,
                status_code: None,
                message: list_err.message,
                models: vec![],
            })
        }
    }
}

/// Strict Schema-Only Prompt Allowlist Builder (T4-03):
/// - Accepts ONLY structural table/column/PK/FK metadata from `SchemaSnapshot` (ZERO row data, ZERO SQL literals).
/// - Redacts emails, tokens, passwords, and raw URIs from user question before prompt assembly.
pub fn build_schema_only_prompt(
    provider: AiProvider,
    endpoint_host: &str,
    engine: EngineKind,
    snapshot: &SchemaSnapshot,
    selected_tables: Option<&[String]>,
    user_question: &str,
) -> Result<(String, PromptAuditSummary), ApiError> {
    let trimmed_q = user_question.trim();
    if trimmed_q.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "AI 提问内容不能为空",
        ));
    }

    let clean_question = redact_log_message(trimmed_q);
    let redacted_user_input = clean_question != trimmed_q;

    let filter_set: Option<HashSet<String>> = selected_tables.and_then(|list| {
        if list.is_empty() {
            None
        } else {
            Some(list.iter().map(|s| s.to_ascii_lowercase()).collect())
        }
    });

    let allowed_tables: Vec<&TableMeta> = snapshot
        .tables
        .iter()
        .filter(|t| {
            filter_set
                .as_ref()
                .map(|set| set.contains(&t.name.to_ascii_lowercase()))
                .unwrap_or(true)
        })
        .take(32)
        .collect();

    let (schema_lines, included_tables, total_columns) = format_schema_lines(&allowed_tables);

    let prompt = format!(
        "Dialect: {engine:?}\nPolicy: SCHEMA-ONLY (0 data rows attached). Return ONE safe SQL query without markdown fences.\nSchema:\n{}\nQuestion: {}",
        if schema_lines.is_empty() {
            "- (no tables)".to_string()
        } else {
            schema_lines.join("\n")
        },
        clean_question
    );

    let audit = PromptAuditSummary {
        provider,
        endpoint_host: endpoint_host.to_string(),
        schema_only: true,
        included_tables,
        total_columns,
        redacted_user_input,
        prompt_preview: prompt.clone(),
    };

    Ok((prompt, audit))
}

fn format_schema_lines(tables: &[&TableMeta]) -> (Vec<String>, Vec<String>, usize) {
    let mut schema_lines = Vec::new();
    let mut included_tables = Vec::with_capacity(tables.len());
    let mut total_columns = 0usize;

    for tbl in tables {
        included_tables.push(tbl.name.clone());
        total_columns += tbl.columns.len();
        let cols_desc: Vec<String> = tbl
            .columns
            .iter()
            .map(|c| {
                let pk = if c.is_primary_key { " PK" } else { "" };
                let nn = if !c.nullable { " NOT NULL" } else { "" };
                format!("{} {}{}{}", c.name, c.data_type, pk, nn)
            })
            .collect();
        let fk_desc: Vec<String> = tbl
            .foreign_keys
            .iter()
            .map(|fk| format!("FK {} -> {}({})", fk.from_column, fk.to_table, fk.to_column))
            .collect();
        if fk_desc.is_empty() {
            schema_lines.push(format!("- TABLE {} ({})", tbl.name, cols_desc.join(", ")));
        } else {
            schema_lines.push(format!(
                "- TABLE {} ({}; {})",
                tbl.name,
                cols_desc.join(", "),
                fk_desc.join(", ")
            ));
        }
    }

    (schema_lines, included_tables, total_columns)
}

/// Builds a compact Schema-Only Fill-In-The-Middle prompt for inline SQL Ghost Text completion.
/// Automatically prioritizes active tables in the current statement + their 1-hop FK neighbors.
pub fn build_inline_completion_prompt(
    engine: EngineKind,
    snapshot: &SchemaSnapshot,
    active_tables: &[String],
    prefix_sql: &str,
    suffix_sql: &str,
) -> (String, Vec<String>) {
    let clean_prefix = redact_log_message(prefix_sql);
    let clean_suffix = redact_log_message(suffix_sql);

    let mut priority_set: HashSet<String> = active_tables
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();

    // Expand 1-hop FK neighbors of active tables for smart JOIN completion
    for tbl in &snapshot.tables {
        let lower = tbl.name.to_ascii_lowercase();
        if priority_set.contains(&lower) {
            for fk in &tbl.foreign_keys {
                priority_set.insert(fk.to_table.to_ascii_lowercase());
            }
        } else if tbl
            .foreign_keys
            .iter()
            .any(|fk| priority_set.contains(&fk.to_table.to_ascii_lowercase()))
        {
            priority_set.insert(lower);
        }
    }

    let mut chosen: Vec<&TableMeta> = if priority_set.is_empty() {
        snapshot.tables.iter().take(16).collect()
    } else {
        let mut first: Vec<&TableMeta> = snapshot
            .tables
            .iter()
            .filter(|t| priority_set.contains(&t.name.to_ascii_lowercase()))
            .collect();
        if first.len() < 12 {
            for t in &snapshot.tables {
                if first.len() >= 12 {
                    break;
                }
                if !priority_set.contains(&t.name.to_ascii_lowercase()) {
                    first.push(t);
                }
            }
        }
        first.truncate(16);
        first
    };

    if chosen.is_empty() {
        chosen = snapshot.tables.iter().take(12).collect();
    }

    let (schema_lines, included_tables, _) = format_schema_lines(&chosen);
    let prompt = format!(
        "Dialect: {engine:?}\nSchema (SCHEMA-ONLY, 0 row data):\n{}\n\nComplete the SQL strictly at <CURSOR>. Output ONLY the text to insert at <CURSOR> (no markdown fences, no explanations, do NOT repeat text before <CURSOR>).\n\nSQL:\n{clean_prefix}<CURSOR>{clean_suffix}",
        if schema_lines.is_empty() {
            "- (no tables)".to_string()
        } else {
            schema_lines.join("\n")
        }
    );

    (prompt, included_tables)
}

/// Deterministic offline inline completion helper when `LocalOffline` provider is active.
pub fn synthesize_offline_inline_completion(
    engine: EngineKind,
    snapshot: &SchemaSnapshot,
    prefix_sql: &str,
) -> String {
    let trimmed = prefix_sql.trim_end();
    if trimmed.is_empty() {
        return String::new();
    }
    // If the user ended with a SQL comment describing intent, synthesize a query on the next line
    if let Some(last_line) = trimmed.lines().last() {
        let l = last_line.trim();
        if let Some(comment) = l.strip_prefix("--") {
            let (sql, _) = synthesize_offline_schema_sql(engine, snapshot, None, comment.trim());
            let sep = if prefix_sql.ends_with('\n') { "" } else { "\n" };
            return format!("{sep}{sql}");
        }
    }
    let upper = trimmed.to_ascii_uppercase();
    if upper.ends_with("SELECT") {
        if let Some(tbl) = snapshot.tables.first() {
            let cols: Vec<&str> = tbl
                .columns
                .iter()
                .take(5)
                .map(|c| c.name.as_str())
                .collect();
            let proj = if cols.is_empty() {
                "*".to_string()
            } else {
                cols.join(", ")
            };
            return format!(" {proj}\nFROM {}\nLIMIT 100;", tbl.name);
        }
    }
    if upper.ends_with("FROM") {
        if let Some(tbl) = snapshot.tables.first() {
            return format!(" {} LIMIT 100;", tbl.name);
        }
    }
    String::new()
}

/// Mandatory Rust SQL Guard verification gate for EVERY AI-generated SQL statement.
pub fn analyze_generated_sql_with_guard(
    engine: EngineKind,
    sql: &str,
) -> (AiSqlGuardVerdict, Vec<String>) {
    let dialect = match engine {
        EngineKind::Sqlite => SqlDialect::Sqlite,
        EngineKind::Postgres => SqlDialect::Postgres,
        EngineKind::Mysql => SqlDialect::Mysql,
    };

    let ro_res = DefaultSqlGuard.analyze(SqlGuardRequest {
        dialect,
        sql,
        mode: SqlExecutionMode::ReadOnly,
        allow_multi_statement: false,
    });

    match ro_res {
        Ok(_) => (AiSqlGuardVerdict::ReadOnlySafe, vec![]),
        Err(SqlGuardError::WriteBlocked { reason, .. }) => {
            match DefaultSqlGuard.analyze(SqlGuardRequest {
                dialect,
                sql,
                mode: SqlExecutionMode::Write,
                allow_multi_statement: false,
            }) {
                Ok(analysis) => {
                    if analysis.requires_confirmation
                        || analysis.statements.iter().any(|s| s.is_dangerous)
                    {
                        (
                            AiSqlGuardVerdict::DangerousBlocked,
                            vec![
                                "Rust SQL Guard 拦截高危 AI 语句（无 WHERE 的 DELETE/UPDATE 或破坏性操作）"
                                    .to_string(),
                            ],
                        )
                    } else {
                        (
                            AiSqlGuardVerdict::WriteRequiresUnlock,
                            vec![format!(
                                "AI 生成了写操作语句（{reason}）；执行前请人工核对，PROD 环境需临时解锁。"
                            )],
                        )
                    }
                }
                Err(danger_err) => (
                    AiSqlGuardVerdict::DangerousBlocked,
                    vec![format!(
                        "Rust SQL Guard 拦截高危/多语句 AI 输出：{danger_err}"
                    )],
                ),
            }
        }
        Err(other) => (
            AiSqlGuardVerdict::DangerousBlocked,
            vec![format!("Rust SQL Guard 拦截 AI 输出：{other}")],
        ),
    }
}

/// Deterministic offline schema-aware SQL synthesizer (zero network, 100% Schema-Only).
pub fn synthesize_offline_schema_sql(
    engine: EngineKind,
    snapshot: &SchemaSnapshot,
    selected_tables: Option<&[String]>,
    question: &str,
) -> (String, String) {
    let q_lower = question.to_ascii_lowercase();
    let filter_set: Option<HashSet<String>> = selected_tables.and_then(|list| {
        if list.is_empty() {
            None
        } else {
            Some(list.iter().map(|s| s.to_ascii_lowercase()).collect())
        }
    });

    let tables: Vec<&TableMeta> = snapshot
        .tables
        .iter()
        .filter(|t| {
            filter_set
                .as_ref()
                .map(|set| set.contains(&t.name.to_ascii_lowercase()))
                .unwrap_or(true)
        })
        .collect();

    let Some(primary_tbl) = tables
        .iter()
        .find(|t| q_lower.contains(&t.name.to_ascii_lowercase()))
        .copied()
        .or_else(|| tables.first().copied())
    else {
        return (
            "SELECT 1 AS status;".to_string(),
            "当前连接无可用表结构，返回基础健康探针查询。".to_string(),
        );
    };

    let q_tbl = quote_ident_for_engine(engine, &primary_tbl.name)
        .unwrap_or_else(|_| format!("\"{}\"", primary_tbl.name));
    let pk_col = primary_tbl
        .columns
        .iter()
        .find(|c| c.is_primary_key)
        .or_else(|| primary_tbl.columns.first())
        .map(|c| c.name.as_str())
        .unwrap_or("id");
    let q_pk = quote_ident_for_engine(engine, pk_col).unwrap_or_else(|_| format!("\"{pk_col}\""));

    if (q_lower.contains("join") || question.contains("关联") || question.contains("联合"))
        && !primary_tbl.foreign_keys.is_empty()
    {
        let fk = &primary_tbl.foreign_keys[0];
        let q_to = quote_ident_for_engine(engine, &fk.to_table)
            .unwrap_or_else(|_| format!("\"{}\"", fk.to_table));
        let q_from_col = quote_ident_for_engine(engine, &fk.from_column)
            .unwrap_or_else(|_| format!("\"{}\"", fk.from_column));
        let q_to_col = quote_ident_for_engine(engine, &fk.to_column)
            .unwrap_or_else(|_| format!("\"{}\"", fk.to_column));
        let sql = format!(
            "SELECT a.*, b.*\nFROM {q_tbl} AS a\nINNER JOIN {q_to} AS b ON a.{q_from_col} = b.{q_to_col}\nORDER BY a.{q_pk} DESC\nLIMIT 100;"
        );
        return (
            sql,
            format!(
                "已基于真实外键 {}.{} -> {}.{} 生成 Schema-Only 关联查询。",
                primary_tbl.name, fk.from_column, fk.to_table, fk.to_column
            ),
        );
    }

    if q_lower.contains("count")
        || q_lower.contains("sum")
        || question.contains("统计")
        || question.contains("总数")
        || question.contains("行数")
        || question.contains("汇总")
    {
        let group_col = primary_tbl
            .columns
            .iter()
            .find(|c| !c.is_primary_key && c.data_type.to_ascii_uppercase().contains("TEXT"));
        if q_lower.contains("group") || question.contains("分组") || question.contains("按") {
            if let Some(gc) = group_col {
                let q_gc = quote_ident_for_engine(engine, &gc.name)
                    .unwrap_or_else(|_| format!("\"{}\"", gc.name));
                let sql = format!(
                    "SELECT {q_gc}, COUNT(*) AS row_count\nFROM {q_tbl}\nGROUP BY {q_gc}\nORDER BY row_count DESC\nLIMIT 50;"
                );
                return (
                    sql,
                    format!(
                        "已基于表 {} 的字段 {} 生成分组统计查询。",
                        primary_tbl.name, gc.name
                    ),
                );
            }
        }

        let sql = format!(
            "SELECT COUNT(*) AS total_rows, MIN({q_pk}) AS min_pk, MAX({q_pk}) AS max_pk\nFROM {q_tbl};"
        );
        return (
            sql,
            format!("已基于表 {} 生成行数与主键范围统计查询。", primary_tbl.name),
        );
    }

    if q_lower.contains("explain") || question.contains("执行计划") || question.contains("性能")
    {
        let prefix = match engine {
            EngineKind::Sqlite => "EXPLAIN QUERY PLAN",
            EngineKind::Postgres | EngineKind::Mysql => "EXPLAIN",
        };
        let sql = format!("{prefix}\nSELECT *\nFROM {q_tbl}\nORDER BY {q_pk} ASC\nLIMIT 100;");
        return (
            sql,
            format!("已生成表 {} 的只读执行计划分析语句。", primary_tbl.name),
        );
    }

    let col_list: Vec<String> = primary_tbl
        .columns
        .iter()
        .take(8)
        .map(|c| {
            quote_ident_for_engine(engine, &c.name).unwrap_or_else(|_| format!("\"{}\"", c.name))
        })
        .collect();
    let cols_sql = if col_list.is_empty() {
        "*".to_string()
    } else {
        col_list.join(", ")
    };
    let dir =
        if q_lower.contains("latest") || question.contains("最新") || question.contains("倒序")
        {
            "DESC"
        } else {
            "ASC"
        };
    let sql = format!("SELECT {cols_sql}\nFROM {q_tbl}\nORDER BY {q_pk} {dir}\nLIMIT 100;");
    (
        sql,
        format!(
            "已根据表 {} 的 Schema-Only 结构（{} 列）生成只读查询。",
            primary_tbl.name,
            primary_tbl.columns.len()
        ),
    )
}
