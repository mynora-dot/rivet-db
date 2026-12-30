use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::commands::mutation::quote_ident_for_engine;
use crate::drivers::{EngineKind, SchemaSnapshot, TableMeta};
use crate::security::audit::redact_log_message;
use crate::security::keyring::{CredentialKind, CredentialRef, CredentialStore, SecretBytes};
use crate::security::sql_guard::{
    simple_index_creation, DefaultSqlGuard, IndexCreation, SqlDialect, SqlExecutionMode, SqlGuard,
    SqlGuardError, SqlGuardRequest, StatementKind,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExplainAiRating {
    Good,
    Warn,
    Critical,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainAiFinding {
    pub severity: String,
    pub title: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainAiSuggestion {
    pub title: String,
    pub rationale: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sql: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guard_verdict: Option<AiSqlGuardVerdict>,
    #[serde(default)]
    pub guard_warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiExplainPlanResponse {
    pub rating: ExplainAiRating,
    pub summary: String,
    pub execution_flow: Vec<String>,
    pub findings: Vec<ExplainAiFinding>,
    pub suggestions: Vec<ExplainAiSuggestion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_markdown: Option<String>,
    pub prompt_audit: PromptAuditSummary,
    pub provider_used: AiProvider,
    pub model_used: String,
    pub latency_ms: u64,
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

    // Like the console, classify the statement in DDL mode. This does not grant
    // execution rights: the write command rechecks the final SQL and capability.
    let result = DefaultSqlGuard.analyze(SqlGuardRequest {
        dialect,
        sql,
        mode: SqlExecutionMode::Ddl,
        allow_multi_statement: false,
    });

    let blocked = |reason: &str| (AiSqlGuardVerdict::DangerousBlocked, vec![reason.to_owned()]);
    let analysis = match result {
        Ok(analysis) => analysis,
        Err(SqlGuardError::MultiStatementBlocked { count }) => {
            return blocked(&format!("检测到 {count} 条 SQL，请让 AI 每次只生成一条。"));
        }
        Err(_) => {
            return blocked("无法确认 SQL 的安全性，请检查语句是否完整、是否符合当前数据库方言。")
        }
    };
    let [stmt] = analysis.statements.as_slice() else {
        return blocked("请让 AI 生成一条完整的 SQL。");
    };
    if analysis.requires_confirmation || stmt.is_dangerous {
        return blocked(match stmt.kind {
            StatementKind::Update | StatementKind::Delete if !stmt.has_where => {
                "缺少 WHERE 条件，可能修改或删除整表数据。请先限定范围。"
            }
            _ => "这条 SQL 包含删除对象、清空数据等高风险操作，已拦截。",
        });
    }
    let warning = if stmt.is_ddl {
        match simple_index_creation(dialect, sql) {
            Some(IndexCreation::Ordinary) => {
                "创建索引可能锁表。请核对目标表、索引列和已有索引，受保护的连接需先解锁 DDL。"
            }
            Some(IndexCreation::Unique) => {
                "唯一索引会限制重复值。请先检查已有数据和写入影响，受保护的连接需先解锁 DDL。"
            }
            None => {
                return blocked(
                    "此类结构或权限变更仅供审阅。若只需新增索引，请单独生成建索引语句。",
                )
            }
        }
    } else if stmt.is_write {
        "执行前请核对写入目标和影响范围，受保护的连接需先解锁写入。"
    } else {
        return (AiSqlGuardVerdict::ReadOnlySafe, vec![]);
    };
    (
        AiSqlGuardVerdict::WriteRequiresUnlock,
        vec![warning.to_owned()],
    )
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

/// Strict Schema-Only Prompt Builder for AI Execution Plan Interpretation.
/// Includes ONLY table/column/PK/FK/index metadata + redacted SQL + redacted EXPLAIN output (ZERO row data).
#[allow(clippy::too_many_arguments)]
pub fn build_explain_plan_prompt(
    provider: AiProvider,
    endpoint_host: &str,
    engine: EngineKind,
    snapshot: &SchemaSnapshot,
    selected_tables: &[String],
    sql: &str,
    explain_text: &str,
    explain_summary: &str,
    detected_insights: &[String],
) -> Result<(String, PromptAuditSummary), ApiError> {
    let trimmed_sql = sql.trim();
    let trimmed_explain = explain_text.trim();
    if trimmed_sql.is_empty() && trimmed_explain.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "缺少待解读的 SQL 或执行计划内容",
        ));
    }

    let clean_sql = redact_log_message(trimmed_sql);
    let clean_explain_full = redact_log_message(trimmed_explain);
    let clean_explain: String = clean_explain_full.chars().take(6000).collect();
    let redacted_user_input = clean_sql != trimmed_sql || clean_explain_full != trimmed_explain;

    let sql_lower = clean_sql.to_ascii_lowercase();
    let explain_lower = clean_explain.to_ascii_lowercase();
    let selected_set: HashSet<String> = selected_tables
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();

    let mut matched_tables: Vec<&TableMeta> = snapshot
        .tables
        .iter()
        .filter(|t| {
            let lower = t.name.to_ascii_lowercase();
            selected_set.contains(&lower)
                || sql_lower.contains(&lower)
                || explain_lower.contains(&lower)
        })
        .take(16)
        .collect();

    if matched_tables.is_empty() {
        matched_tables = snapshot.tables.iter().take(12).collect();
    }

    let matched_names: HashSet<String> = matched_tables
        .iter()
        .map(|t| t.name.to_ascii_lowercase())
        .collect();

    let (schema_lines, included_tables, total_columns) = format_schema_lines(&matched_tables);

    let index_lines: Vec<String> = snapshot
        .indexes
        .iter()
        .filter(|idx| matched_names.contains(&idx.table_name.to_ascii_lowercase()))
        .take(40)
        .map(|idx| {
            let kind = if idx.is_primary {
                "PRIMARY"
            } else if idx.unique {
                "UNIQUE"
            } else {
                "INDEX"
            };
            format!(
                "- {} {} ON {} ({})",
                kind,
                idx.name,
                idx.table_name,
                idx.columns.join(", ")
            )
        })
        .collect();

    let row_est_lines: Vec<String> = matched_tables
        .iter()
        .filter_map(|t| {
            t.row_count_estimate
                .map(|cnt| format!("- {}: ~{} rows", t.name, cnt))
        })
        .collect();

    let mut sections = vec![
        format!("Dialect: {engine:?}"),
        "Policy: SCHEMA-ONLY (0 data rows attached).".to_string(),
        format!(
            "Tables:\n{}",
            if schema_lines.is_empty() {
                "- (no table metadata)".to_string()
            } else {
                schema_lines.join("\n")
            }
        ),
    ];

    if !index_lines.is_empty() {
        sections.push(format!("Existing Indexes:\n{}", index_lines.join("\n")));
    }
    if !row_est_lines.is_empty() {
        sections.push(format!(
            "Estimated Table Sizes:\n{}",
            row_est_lines.join("\n")
        ));
    }
    sections.push(format!("SQL:\n{clean_sql}"));
    if !explain_summary.trim().is_empty() {
        sections.push(format!(
            "Plan Summary: {}",
            redact_log_message(explain_summary.trim())
        ));
    }
    sections.push(format!("EXPLAIN Output:\n{clean_explain}"));
    if !detected_insights.is_empty() {
        let lines: Vec<String> = detected_insights
            .iter()
            .take(12)
            .map(|s| format!("- {}", redact_log_message(s)))
            .collect();
        sections.push(format!("Static Diagnostics:\n{}", lines.join("\n")));
    }

    let prompt = sections.join("\n\n");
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

mod explain_output;
pub use explain_output::parse_explain_plan_llm_output;

fn parse_rating_str(raw: Option<&str>) -> ExplainAiRating {
    match raw.unwrap_or("warn").trim().to_ascii_lowercase().as_str() {
        "good" | "ok" | "healthy" => ExplainAiRating::Good,
        "critical" | "danger" | "high" | "poor" => ExplainAiRating::Critical,
        _ => ExplainAiRating::Warn,
    }
}

fn normalize_finding_severity(raw: Option<&str>) -> String {
    match raw.unwrap_or("medium").trim().to_ascii_lowercase().as_str() {
        "high" | "danger" | "critical" => "high".to_string(),
        "low" | "info" => "low".to_string(),
        "ok" | "good" => "ok".to_string(),
        _ => "medium".to_string(),
    }
}

fn extract_sql_clause_columns(sql: &str, keyword: &str) -> Vec<String> {
    let lower = sql.to_ascii_lowercase();
    let Some(pos) = lower.find(keyword) else {
        return vec![];
    };
    let tail = &sql[pos + keyword.len()..];
    let stop_keywords = [
        " order by",
        " group by",
        " limit",
        " having",
        " offset",
        ";",
    ];
    let mut end = tail.len();
    let tail_lower = tail.to_ascii_lowercase();
    for stop in stop_keywords {
        if stop.trim() == keyword.trim() {
            continue;
        }
        if let Some(idx) = tail_lower.find(stop) {
            if idx < end {
                end = idx;
            }
        }
    }
    let clause = &tail[..end];
    let mut cols = Vec::new();
    for token in clause.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '.')) {
        let t = token.trim();
        if t.is_empty() {
            continue;
        }
        let col = t.rsplit('.').next().unwrap_or(t);
        let col_lower = col.to_ascii_lowercase();
        if matches!(
            col_lower.as_str(),
            "and"
                | "or"
                | "not"
                | "in"
                | "is"
                | "null"
                | "asc"
                | "desc"
                | "between"
                | "like"
                | "true"
                | "false"
        ) || col.chars().all(|c| c.is_ascii_digit())
        {
            continue;
        }
        if !cols.iter().any(|c: &String| c.eq_ignore_ascii_case(col)) {
            cols.push(col.to_string());
        }
    }
    cols
}

/// Deterministic offline execution plan interpreter used when `AiProvider::LocalOffline` is active.
pub fn synthesize_offline_explain_interpretation(
    engine: EngineKind,
    snapshot: &SchemaSnapshot,
    sql: &str,
    explain_text: &str,
) -> (
    ExplainAiRating,
    String,
    Vec<String>,
    Vec<ExplainAiFinding>,
    Vec<ExplainAiSuggestion>,
) {
    let lower_plan = explain_text.to_ascii_lowercase();
    let lower_sql = sql.to_ascii_lowercase();

    let has_full_scan = lower_plan.contains("| all |")
        || lower_plan.contains("\tall\t")
        || lower_plan.contains("\"access_type\": \"all\"")
        || lower_plan.contains("seq scan")
        || lower_plan.contains("scan table")
        || (lower_plan.contains("scan ") && !lower_plan.contains("search "));
    let has_filesort = lower_plan.contains("using filesort")
        || lower_plan.contains("use temp b-tree for order by")
        || lower_plan.contains("external merge");
    let has_temp_table = lower_plan.contains("using temporary")
        || lower_plan.contains("use temp b-tree for group by");
    let has_covering =
        lower_plan.contains("using index") && !lower_plan.contains("using index condition");
    let has_ref_or_range = lower_plan.contains("ref")
        || lower_plan.contains("range")
        || lower_plan.contains("index scan")
        || lower_plan.contains("search ");

    let primary_table = snapshot
        .tables
        .iter()
        .find(|t| lower_sql.contains(&t.name.to_ascii_lowercase()))
        .or_else(|| snapshot.tables.first());

    let where_cols = extract_sql_clause_columns(sql, "where ");
    let order_cols = extract_sql_clause_columns(sql, "order by ");

    let mut flow = Vec::new();
    let mut findings = Vec::new();
    let mut suggestions = Vec::new();

    if let Some(tbl) = primary_table {
        let valid_cols: HashSet<String> = tbl
            .columns
            .iter()
            .map(|c| c.name.to_ascii_lowercase())
            .collect();
        let valid_where: Vec<String> = where_cols
            .iter()
            .filter(|c| valid_cols.contains(&c.to_ascii_lowercase()))
            .cloned()
            .collect();
        let valid_order: Vec<String> = order_cols
            .iter()
            .filter(|c| valid_cols.contains(&c.to_ascii_lowercase()))
            .cloned()
            .collect();

        if has_full_scan {
            flow.push(format!(
                "1. 扫描阶段：数据库对表 `{}` 执行了全表扫描，需要逐行读取并过滤记录。",
                tbl.name
            ));
            findings.push(ExplainAiFinding {
                severity: "high".to_string(),
                title: "存在全表扫描风险".to_string(),
                detail: format!(
                    "表 `{}` 未能通过高选择性索引定位数据，数据量增长后查询延迟和磁盘 I/O 会线性上升。",
                    tbl.name
                ),
            });
        } else if has_ref_or_range {
            flow.push(format!(
                "1. 索引定位：查询在表 `{}` 上成功命中了索引进行范围或等值查找，避免了全表扫描。",
                tbl.name
            ));
            findings.push(ExplainAiFinding {
                severity: "ok".to_string(),
                title: "已命中索引过滤".to_string(),
                detail: format!(
                    "表 `{}` 的访问方式已利用现有索引快速缩小候选行集，基础过滤效率良好。",
                    tbl.name
                ),
            });
        } else {
            flow.push(format!(
                "1. 读取表 `{}` 并按执行计划顺序计算过滤与投影字段。",
                tbl.name
            ));
        }

        if has_filesort {
            flow.push(
                "2. 排序阶段：命中索引的顺序与 ORDER BY 不一致，触发了额外的 Filesort / 临时排序步骤。"
                    .to_string(),
            );
            findings.push(ExplainAiFinding {
                severity: "medium".to_string(),
                title: "触发额外排序 (Using filesort)".to_string(),
                detail:
                    "当前索引虽然能过滤 WHERE 条件，但无法直接按 ORDER BY 顺序输出，当单次命中的行数增多时会消耗额外 CPU 与排序缓冲内存。"
                        .to_string(),
            });

            if !valid_where.is_empty() && !valid_order.is_empty() {
                let mut idx_cols = valid_where.clone();
                for oc in &valid_order {
                    if !idx_cols.iter().any(|c| c.eq_ignore_ascii_case(oc)) {
                        idx_cols.push(oc.clone());
                    }
                }
                let idx_name = format!("idx_{}_{}", tbl.name, idx_cols.join("_"));
                let q_tbl =
                    quote_ident_for_engine(engine, &tbl.name).unwrap_or_else(|_| tbl.name.clone());
                let q_cols: Vec<String> = idx_cols
                    .iter()
                    .map(|c| quote_ident_for_engine(engine, c).unwrap_or_else(|_| c.clone()))
                    .collect();
                let ddl = format!(
                    "CREATE INDEX {idx_name} ON {q_tbl} ({});",
                    q_cols.join(", ")
                );
                let (verdict, warnings) = analyze_generated_sql_with_guard(engine, &ddl);
                suggestions.push(ExplainAiSuggestion {
                    title: format!("建立联合索引消除排序（{}）", idx_cols.join(", ")),
                    rationale:
                        "遵循最左前缀原则，将等值过滤列放在前面、排序列放在后面，可直接按索引有序扫描并消除 Using filesort。"
                            .to_string(),
                    sql: Some(ddl),
                    guard_verdict: Some(verdict),
                    guard_warnings: warnings,
                });
            }
        }

        if has_full_scan && !valid_where.is_empty() && suggestions.is_empty() {
            let idx_cols: Vec<String> = valid_where.iter().take(3).cloned().collect();
            let idx_name = format!("idx_{}_{}", tbl.name, idx_cols.join("_"));
            let q_tbl =
                quote_ident_for_engine(engine, &tbl.name).unwrap_or_else(|_| tbl.name.clone());
            let q_cols: Vec<String> = idx_cols
                .iter()
                .map(|c| quote_ident_for_engine(engine, c).unwrap_or_else(|_| c.clone()))
                .collect();
            let ddl = format!(
                "CREATE INDEX {idx_name} ON {q_tbl} ({});",
                q_cols.join(", ")
            );
            let (verdict, warnings) = analyze_generated_sql_with_guard(engine, &ddl);
            suggestions.push(ExplainAiSuggestion {
                title: format!("为 WHERE 条件列添加索引（{}）", idx_cols.join(", ")),
                rationale: "为高频过滤列创建索引可将全表扫描优化为索引查找，显著减少扫描行数。"
                    .to_string(),
                sql: Some(ddl),
                guard_verdict: Some(verdict),
                guard_warnings: warnings,
            });
        }
    } else {
        flow.push("1. 按执行计划节点顺序执行扫描、过滤与结果投影。".to_string());
    }

    if has_temp_table {
        flow.push(
            "3. 聚合/去重阶段：构建了内部临时表 (Using temporary) 以完成分组或排序。".to_string(),
        );
        findings.push(ExplainAiFinding {
            severity: "medium".to_string(),
            title: "使用内部临时表 (Using temporary)".to_string(),
            detail: "GROUP BY / DISTINCT 无法直接复用索引顺序，数据量大时可能落盘临时表。"
                .to_string(),
        });
    }

    if has_covering {
        findings.push(ExplainAiFinding {
            severity: "ok".to_string(),
            title: "命中覆盖索引 (Using index)".to_string(),
            detail: "查询所需列可全部从索引页返回，无需回表读取主表数据。".to_string(),
        });
    }

    if !lower_sql.contains("limit ") && lower_sql.trim_start().starts_with("select") {
        suggestions.push(ExplainAiSuggestion {
            title: "按需增加 LIMIT 分页限制".to_string(),
            rationale:
                "当前查询未限制返回行数；在列表查询场景下配合 LIMIT（或游标分页）可避免大结果集拖慢排序与网络传输。"
                    .to_string(),
            sql: None,
            guard_verdict: None,
            guard_warnings: vec![],
        });
    }

    if suggestions.is_empty() {
        suggestions.push(ExplainAiSuggestion {
            title: "保持当前索引策略并持续关注数据量增长".to_string(),
            rationale: "当前执行计划未发现明显全表扫描或高开销临时表，可定期结合真实慢日志复核。"
                .to_string(),
            sql: None,
            guard_verdict: None,
            guard_warnings: vec![],
        });
    }

    let (rating, summary) = if has_full_scan {
        (
            ExplainAiRating::Critical,
            "执行计划存在全表扫描瓶颈，建议优先为高频过滤字段补充索引以降低扫描成本。".to_string(),
        )
    } else if has_filesort || has_temp_table {
        (
            ExplainAiRating::Warn,
            "查询已命中索引过滤，但存在额外排序或临时表开销，建议通过联合索引进一步优化排序路径。"
                .to_string(),
        )
    } else {
        (
            ExplainAiRating::Good,
            "当前执行计划整体表现良好，已有效利用索引定位数据且未发现明显性能瓶颈。".to_string(),
        )
    };

    (rating, summary, flow, findings, suggestions)
}

#[cfg(test)]
mod explain_ai_tests {
    use super::*;
    use crate::drivers::{ColumnMeta, IndexMeta, SchemaSnapshot, TableMeta};

    fn sample_orders_snapshot() -> SchemaSnapshot {
        SchemaSnapshot {
            conn_id: "c1".to_string(),
            generation: 1,
            schema_hash: "h1".to_string(),
            schemas: vec!["rivet_test".to_string()],
            tables: vec![TableMeta {
                schema: Some("rivet_test".to_string()),
                name: "orders".to_string(),
                columns: vec![
                    ColumnMeta {
                        name: "id".to_string(),
                        data_type: "BIGINT".to_string(),
                        nullable: false,
                        is_primary_key: true,
                    },
                    ColumnMeta {
                        name: "user_id".to_string(),
                        data_type: "BIGINT".to_string(),
                        nullable: false,
                        is_primary_key: false,
                    },
                    ColumnMeta {
                        name: "created_at".to_string(),
                        data_type: "DATETIME".to_string(),
                        nullable: false,
                        is_primary_key: false,
                    },
                ],
                foreign_keys: vec![],
                row_count_estimate: Some(12000),
                data_length_bytes: None,
                engine: Some("InnoDB".to_string()),
                update_time: None,
                comment: None,
            }],
            views: vec![],
            indexes: vec![IndexMeta {
                schema: Some("rivet_test".to_string()),
                name: "fk_orders_user".to_string(),
                table_name: "orders".to_string(),
                columns: vec!["user_id".to_string()],
                unique: false,
                is_primary: false,
                method: Some("BTREE".to_string()),
                definition_sql: None,
            }],
            triggers: vec![],
            routines: vec![],
        }
    }

    #[test]
    fn build_explain_plan_prompt_includes_existing_indexes_and_zero_row_data() {
        let snap = sample_orders_snapshot();
        let (prompt, audit) = build_explain_plan_prompt(
            AiProvider::LocalOffline,
            "local-offline",
            EngineKind::Mysql,
            &snap,
            &[],
            "SELECT id FROM orders WHERE user_id = 71 ORDER BY created_at DESC",
            "id | table | type | key | Extra\n1 | o | ref | fk_orders_user | Using filesort",
            "Using filesort",
            &["[WARN] Using filesort".to_string()],
        )
        .expect("prompt should build");

        assert!(audit.schema_only);
        assert_eq!(audit.included_tables, vec!["orders".to_string()]);
        assert!(prompt.contains("Existing Indexes:"));
        assert!(prompt.contains("fk_orders_user ON orders (user_id)"));
        assert!(prompt.contains("Using filesort"));
    }

    #[test]
    fn offline_interpreter_recommends_composite_index_for_filesort() {
        let snap = sample_orders_snapshot();
        let (rating, summary, flow, findings, suggestions) =
            synthesize_offline_explain_interpretation(
                EngineKind::Mysql,
                &snap,
                "SELECT o.id FROM orders AS o WHERE o.user_id = 71 ORDER BY o.created_at DESC;",
                "1 | SIMPLE | o | ref | fk_orders_user | 2 | Using filesort",
            );

        assert_eq!(rating, ExplainAiRating::Warn);
        assert!(summary.contains("排序"));
        assert!(!flow.is_empty());
        assert!(findings.iter().any(|f| f.title.contains("Using filesort")));
        let ddl = suggestions
            .iter()
            .find_map(|s| s.sql.as_deref())
            .expect("should synthesize CREATE INDEX DDL");
        assert!(ddl.contains("CREATE INDEX"));
        assert!(ddl.contains("user_id"));
        assert!(ddl.contains("created_at"));
    }

    #[test]
    fn parses_fenced_json_and_falls_back_cleanly_for_markdown() {
        let raw_json = r#"```json
{
  "rating": "warn",
  "summary": "已命中用户索引，但存在额外排序。",
  "executionFlow": ["通过 fk_orders_user 定位 user_id=71 的记录", "对结果按 created_at 倒序做 Filesort"],
  "findings": [{"severity": "medium", "title": "Using filesort", "detail": "单列索引无法覆盖排序列"}],
  "suggestions": [{"title": "创建联合索引", "rationale": "消除排序", "sql": "CREATE INDEX idx_orders_user_created ON orders (user_id, created_at);"}]
}
```"#;
        let (rating, summary, flow, findings, suggestions, md) =
            parse_explain_plan_llm_output(EngineKind::Mysql, raw_json);
        assert_eq!(rating, ExplainAiRating::Warn);
        assert_eq!(summary, "已命中用户索引，但存在额外排序。");
        assert_eq!(flow.len(), 2);
        assert_eq!(findings.len(), 1);
        assert_eq!(suggestions.len(), 1);
        assert!(suggestions[0]
            .sql
            .as_deref()
            .unwrap()
            .contains("CREATE INDEX"));
        assert!(md.is_none());

        let (_, fb_summary, _, _, _, fb_md) =
            parse_explain_plan_llm_output(EngineKind::Mysql, "## 总体分析\n查询存在 filesort。");
        assert_eq!(fb_summary, "总体分析");
        assert!(fb_md.unwrap().contains("filesort"));
    }
}
