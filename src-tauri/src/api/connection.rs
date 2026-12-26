use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::drivers::error::redact_connection_error;
use crate::drivers::EngineKind;
use crate::security::audit::redact_log_message;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum TlsMode {
    #[default]
    Disable,
    Prefer,
    Require,
    VerifyCa,
    VerifyFull,
}

/// Non-secret TLS/SSL configuration stored in `rivet_meta.db::tls_config_json`.
/// Private key content is NEVER stored in JSON — only an OS Keyring pointer (`client_key_ref`)
/// or an explicit local key file path (`client_key_path`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TlsConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub mode: TlsMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ca_cert_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_cert_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_key_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_key_ref: Option<String>,
}

impl TlsConfig {
    /// Parses `tls_config_json` while staying compatible with legacy `{"enabled": true}` records.
    pub fn from_json_compat(raw: &str) -> Self {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed == "{}" {
            return Self::default();
        }
        let mut cfg: Self = serde_json::from_str(trimmed).unwrap_or_default();
        if cfg.enabled && cfg.mode == TlsMode::Disable {
            cfg.mode = TlsMode::Require;
        } else if !cfg.enabled && cfg.mode != TlsMode::Disable {
            cfg.enabled = true;
        }
        cfg
    }

    pub fn from_legacy_flag(use_tls: bool) -> Self {
        if use_tls {
            Self {
                enabled: true,
                mode: TlsMode::Require,
                ..Default::default()
            }
        } else {
            Self::default()
        }
    }

    pub fn validate(&self) -> Result<(), ApiError> {
        if !self.enabled && self.mode == TlsMode::Disable {
            return Ok(());
        }
        if let Some(ref r) = self.client_key_ref {
            if !r.is_empty() && !r.starts_with("keyring://") {
                return Err(ApiError::new(
                    ErrorCode::TlsConfigInvalid,
                    "TLS client key reference must use keyring:// scheme",
                ));
            }
        }
        if let Some(ref ca) = self.ca_cert_path {
            let trimmed = ca.trim();
            if !trimmed.is_empty() && !Path::new(trimmed).exists() {
                return Err(ApiError::new(
                    ErrorCode::TlsConfigInvalid,
                    format!("TLS CA certificate file not found: {trimmed}"),
                ));
            }
        }
        let has_client_cert = self
            .client_cert_path
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        let has_client_key_path = self
            .client_key_path
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        let has_client_key_ref = self
            .client_key_ref
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        if has_client_cert {
            let cert = self.client_cert_path.as_deref().unwrap().trim();
            if !Path::new(cert).exists() {
                return Err(ApiError::new(
                    ErrorCode::TlsConfigInvalid,
                    format!("TLS client certificate file not found: {cert}"),
                ));
            }
            if !has_client_key_path && !has_client_key_ref {
                return Err(ApiError::new(
                    ErrorCode::TlsConfigInvalid,
                    "TLS client certificate requires a matching client key path or Keyring entry",
                ));
            }
        }
        if has_client_key_path {
            let key_path = self.client_key_path.as_deref().unwrap().trim();
            if !Path::new(key_path).exists() {
                return Err(ApiError::new(
                    ErrorCode::TlsConfigInvalid,
                    format!("TLS client key file not found: {key_path}"),
                ));
            }
        }
        Ok(())
    }

    pub fn to_meta_json(&self) -> Result<String, ApiError> {
        let mut normalized = self.clone();
        if normalized.enabled && normalized.mode == TlsMode::Disable {
            normalized.mode = TlsMode::Require;
        }
        if !normalized.enabled && normalized.mode != TlsMode::Disable {
            normalized.enabled = true;
        }
        serde_json::to_string(&normalized)
            .map_err(|e| ApiError::new(ErrorCode::Internal, format!("serialize tls config: {e}")))
    }
}

/// SSH authentication method stored in JSON.
/// Naming intentionally avoids `"password"` / `"passphrase"` / `"privateKey"` substrings
/// so `rivet_meta.db::reject_plaintext_secrets` stays strictly enforced.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SshAuthMethod {
    #[default]
    KeyFile,
    KeyringPem,
    UserPass,
    Agent,
}

fn default_ssh_port() -> u16 {
    22
}

fn default_keepalive_secs() -> u32 {
    30
}

/// Non-secret SSH tunnel configuration stored in `rivet_meta.db::ssh_config_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default)]
    pub auth_method: SshAuthMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_file_path: Option<String>,
    /// Keyring pointer for imported SSH private key PEM (`keyring://ssh-private-key/...`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_ref: Option<String>,
    /// Keyring pointer for SSH key passphrase (`keyring://ssh-passphrase/...`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pass_ref: Option<String>,
    /// Keyring pointer for SSH login password (`keyring://ssh-password/...`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_ref: Option<String>,
    #[serde(default = "default_keepalive_secs")]
    pub keepalive_secs: u32,
    #[serde(default = "default_true")]
    pub strict_host_key: bool,
}

fn default_true() -> bool {
    true
}

impl Default for SshConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            host: None,
            port: default_ssh_port(),
            username: None,
            auth_method: SshAuthMethod::KeyFile,
            key_file_path: None,
            key_ref: None,
            pass_ref: None,
            secret_ref: None,
            keepalive_secs: default_keepalive_secs(),
            strict_host_key: true,
        }
    }
}

impl SshConfig {
    pub fn from_json_compat(raw: &str) -> Self {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed == "{}" {
            return Self::default();
        }
        serde_json::from_str(trimmed).unwrap_or_default()
    }

    pub fn validate(&self) -> Result<(), ApiError> {
        if !self.enabled {
            return Ok(());
        }
        if self.host.as_deref().is_none_or(|h| h.trim().is_empty()) {
            return Err(ApiError::new(
                ErrorCode::SshTunnelFailed,
                "SSH host is required when SSH tunnel is enabled",
            ));
        }
        if self.port == 0 {
            return Err(ApiError::new(
                ErrorCode::SshTunnelFailed,
                "SSH port must be between 1 and 65535",
            ));
        }
        if self.username.as_deref().is_none_or(|u| u.trim().is_empty()) {
            return Err(ApiError::new(
                ErrorCode::SshTunnelFailed,
                "SSH username is required when SSH tunnel is enabled",
            ));
        }
        for (name, r) in [
            ("keyRef", &self.key_ref),
            ("passRef", &self.pass_ref),
            ("secretRef", &self.secret_ref),
        ] {
            if let Some(val) = r {
                if !val.is_empty() && !val.starts_with("keyring://") {
                    return Err(ApiError::new(
                        ErrorCode::SshTunnelFailed,
                        format!("SSH {name} must use keyring:// scheme"),
                    ));
                }
            }
        }
        if self.auth_method == SshAuthMethod::KeyFile {
            if let Some(ref kp) = self.key_file_path {
                let trimmed = kp.trim();
                if !trimmed.is_empty() && !Path::new(trimmed).exists() {
                    return Err(ApiError::new(
                        ErrorCode::SshTunnelFailed,
                        format!("SSH key file not found: {trimmed}"),
                    ));
                }
            }
        }
        Ok(())
    }

    pub fn to_meta_json(&self) -> Result<String, ApiError> {
        serde_json::to_string(self)
            .map_err(|e| ApiError::new(ErrorCode::Internal, format!("serialize ssh config: {e}")))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ProxyKind {
    #[default]
    Http,
    Socks5,
}

fn default_proxy_port() -> u16 {
    1080
}

/// Non-secret HTTP / SOCKS5 proxy configuration stored in `rivet_meta.db::proxy_config_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub kind: ProxyKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(default = "default_proxy_port")]
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// Keyring pointer for proxy credential (`keyring://proxy-password/...`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_ref: Option<String>,
}

impl Default for ProxyConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            kind: ProxyKind::Http,
            host: None,
            port: default_proxy_port(),
            username: None,
            auth_ref: None,
        }
    }
}

impl ProxyConfig {
    pub fn from_json_compat(raw: &str) -> Self {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed == "{}" {
            return Self::default();
        }
        serde_json::from_str(trimmed).unwrap_or_default()
    }

    pub fn validate(&self) -> Result<(), ApiError> {
        if !self.enabled {
            return Ok(());
        }
        if self.host.as_deref().is_none_or(|h| h.trim().is_empty()) {
            return Err(ApiError::new(
                ErrorCode::ProxyFailed,
                "proxy host is required when proxy is enabled",
            ));
        }
        if self.port == 0 {
            return Err(ApiError::new(
                ErrorCode::ProxyFailed,
                "proxy port must be between 1 and 65535",
            ));
        }
        if let Some(ref r) = self.auth_ref {
            if !r.is_empty() && !r.starts_with("keyring://") {
                return Err(ApiError::new(
                    ErrorCode::ProxyFailed,
                    "proxy authRef must use keyring:// scheme",
                ));
            }
        }
        Ok(())
    }

    pub fn to_meta_json(&self) -> Result<String, ApiError> {
        serde_json::to_string(self)
            .map_err(|e| ApiError::new(ErrorCode::Internal, format!("serialize proxy config: {e}")))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DiagnosticCategory {
    FileNotFound,
    PermissionDenied,
    KeyringUnavailable,
    DnsResolution,
    ConnectionRefused,
    NetworkUnreachable,
    Timeout,
    AuthFailed,
    DatabaseNotFound,
    TlsCertificate,
    TlsHandshake,
    SshTunnelFailed,
    ProxyFailed,
    Validation,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticStep {
    pub stage: String,
    pub ok: bool,
    pub latency_ms: u64,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionDiagnostic {
    pub category: DiagnosticCategory,
    pub code: ErrorCode,
    pub stage: String,
    pub summary: String,
    pub detail: String,
    pub suggestions: Vec<String>,
    pub retryable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
    #[serde(default)]
    pub databases: Vec<String>,
    #[serde(default)]
    pub schemas: Vec<String>,
    #[serde(default)]
    pub steps: Vec<DiagnosticStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostic: Option<ConnectionDiagnostic>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogDiscoveryResponse {
    pub engine: EngineKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_schema: Option<String>,
    pub databases: Vec<String>,
    pub schemas: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PickFileKind {
    SqliteDb,
    TlsCaCert,
    TlsClientCert,
    TlsClientKey,
    SshKeyFile,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickFileRequest {
    pub kind: PickFileKind,
    #[serde(default)]
    pub allow_create: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickFileResponse {
    pub cancelled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_size_bytes: Option<u64>,
    pub exists: bool,
}

/// Validates a PostgreSQL schema identifier before placing it into startup `search_path` options.
pub fn validate_schema_identifier(schema: &str) -> Result<String, ApiError> {
    let trimmed = schema.trim();
    if trimmed.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "schema name must not be empty",
        ));
    }
    if trimmed.len() > 128
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '$'))
    {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "invalid schema identifier (only alphanumeric, '_', '-', '$' allowed)",
        ));
    }
    Ok(trimmed.to_string())
}

/// Redacts secrets from connection errors and produces actionable structured diagnostics.
pub fn classify_connection_error(
    stage: &str,
    raw_err: &str,
    engine: EngineKind,
) -> ConnectionDiagnostic {
    let detail = redact_log_message(&redact_connection_error(raw_err));
    let lower = detail.to_ascii_lowercase();

    let (category, code, summary, suggestions, retryable) = if lower.contains("credential store")
        || lower.contains("keyring")
    {
        (
            DiagnosticCategory::KeyringUnavailable,
            ErrorCode::CredentialStoreUnavailable,
            "系统凭证库（OS Keyring）不可用".to_string(),
            vec![
                "确认 Windows Credential Manager 或 macOS Keychain 服务正常且未锁定".to_string(),
                "Rivet 拒绝将密码降级为明文落盘，请恢复系统凭证库后重试".to_string(),
            ],
            true,
        )
    } else if lower.contains("ssh")
        && (stage == "ssh_tunnel"
            || lower.contains("tunnel")
            || lower.contains("permission denied")
            || lower.contains("host key"))
    {
        (
            DiagnosticCategory::SshTunnelFailed,
            ErrorCode::SshTunnelFailed,
            "SSH 隧道建立失败".to_string(),
            vec![
                "检查 SSH 主机、端口(默认22)、用户名与私钥/密码配置".to_string(),
                "确认本机 OpenSSH 客户端可用，且私钥文件权限安全".to_string(),
                "如启用 StrictHostKeyChecking，请先确认 known_hosts 中已信任该跳板机".to_string(),
            ],
            true,
        )
    } else if stage == "proxy"
        || lower.contains("proxy")
        || lower.contains("407")
        || lower.contains("socks")
    {
        (
            DiagnosticCategory::ProxyFailed,
            ErrorCode::ProxyFailed,
            "网络代理（HTTP/SOCKS5）连接或认证失败".to_string(),
            vec![
                "确认代理地址、端口与协议类型（HTTP / SOCKS5）正确".to_string(),
                "如代理需要认证，请检查用户名与密码".to_string(),
                "确认代理允许 CONNECT 到目标数据库端口".to_string(),
            ],
            true,
        )
    } else if lower.contains("file not found")
        || lower.contains("unable to open database file")
        || lower.contains("no such file")
    {
        (
            DiagnosticCategory::FileNotFound,
            ErrorCode::FileNotFound,
            "数据库或证书文件不存在".to_string(),
            vec![
                "检查 SQLite 文件或 TLS/SSH 证书路径是否正确且未被移动".to_string(),
                "可使用“选择文件...”按钮通过系统原生对话框重新定位".to_string(),
            ],
            false,
        )
    } else if lower.contains("tls")
        || lower.contains("ssl")
        || lower.contains("certificate")
        || lower.contains("cert")
    {
        let is_cert = lower.contains("certificate")
            || lower.contains("unknown issuer")
            || lower.contains("expired")
            || lower.contains("invalid peer")
            || lower.contains("ca ");
        (
            if is_cert {
                DiagnosticCategory::TlsCertificate
            } else {
                DiagnosticCategory::TlsHandshake
            },
            ErrorCode::TlsConfigInvalid,
            if is_cert {
                "TLS 证书校验失败".to_string()
            } else {
                "TLS 加密握手失败".to_string()
            },
            vec![
                "确认已配置正确的 CA 根证书（PEM/CRT 格式）".to_string(),
                "如使用双向 TLS (mTLS)，请同时提供客户端证书与私钥".to_string(),
                "核对 TLS 模式（VerifyFull 要求证书 CN/SAN 与主机名一致）".to_string(),
            ],
            false,
        )
    } else if lower.contains("password authentication failed")
        || lower.contains("access denied")
        || lower.contains("authentication failed")
        || lower.contains("1045")
        || lower.contains("28p01")
    {
        (
            DiagnosticCategory::AuthFailed,
            ErrorCode::ConnectionFailed,
            "数据库身份验证失败".to_string(),
            vec![
                "检查用户名与密码是否正确（编辑连接时留空会沿用 Keyring 旧密码）".to_string(),
                "确认该账号允许从当前客户端 IP 或跳板机登录".to_string(),
            ],
            false,
        )
    } else if lower.contains("does not exist")
        || lower.contains("unknown database")
        || lower.contains("1049")
        || lower.contains("3d000")
    {
        (
            DiagnosticCategory::DatabaseNotFound,
            ErrorCode::ConnectionFailed,
            "目标数据库不存在".to_string(),
            vec![
                "检查数据库名称拼写与大小写".to_string(),
                "点击“获取库/Schema”从服务端选择真实存在的数据库".to_string(),
            ],
            false,
        )
    } else if lower.contains("permission denied") || lower.contains("access is denied") {
        (
            DiagnosticCategory::PermissionDenied,
            ErrorCode::Forbidden,
            "访问权限不足".to_string(),
            vec![
                match engine {
                    EngineKind::Sqlite => "确认当前系统用户对 SQLite 文件及所在目录具有读写权限".to_string(),
                    _ => "确认数据库账号拥有 CONNECT / SELECT 权限".to_string(),
                },
            ],
            false,
        )
    } else if lower.contains("dns")
        || lower.contains("failed to lookup address")
        || lower.contains("name or service not known")
        || lower.contains("no such host")
    {
        (
            DiagnosticCategory::DnsResolution,
            ErrorCode::ConnectionFailed,
            "主机域名解析失败 (DNS)".to_string(),
            vec![
                "检查主机名拼写是否正确".to_string(),
                "如需访问内网域名，请先连接 VPN 或配置 SSH 隧道 / 代理".to_string(),
            ],
            true,
        )
    } else if lower.contains("connection refused") || lower.contains("actively refused") {
        (
            DiagnosticCategory::ConnectionRefused,
            ErrorCode::ConnectionFailed,
            "目标端口拒绝连接".to_string(),
            vec![
                "确认数据库服务已启动并正在监听指定端口".to_string(),
                "检查防火墙规则或是否需要经由 SSH 隧道访问".to_string(),
            ],
            true,
        )
    } else if lower.contains("timed out") || lower.contains("timeout") {
        (
            DiagnosticCategory::Timeout,
            ErrorCode::ConnectionFailed,
            "连接超时".to_string(),
            vec![
                "检查网络连通性、安全组/防火墙策略".to_string(),
                "如位于内网或跨地域，可尝试通过 SSH 隧道或 SOCKS5/HTTP 代理连接".to_string(),
            ],
            true,
        )
    } else if lower.contains("unreachable") || lower.contains("network") {
        (
            DiagnosticCategory::NetworkUnreachable,
            ErrorCode::ConnectionFailed,
            "网络不可达".to_string(),
            vec![
                "确认当前网络、VPN 或代理设置正常".to_string(),
                "点击重试测试连接".to_string(),
            ],
            true,
        )
    } else if stage == "validate" {
        (
            DiagnosticCategory::Validation,
            ErrorCode::InvalidRequest,
            "连接配置校验未通过".to_string(),
            vec!["请检查必填项（名称、主机、端口、数据库路径/名称）后重试".to_string()],
            false,
        )
    } else {
        (
            DiagnosticCategory::Unknown,
            ErrorCode::ConnectionFailed,
            "数据库连接失败".to_string(),
            vec![
                "查看下方脱敏错误详情以定位具体原因".to_string(),
                "确认网络与凭据正常后点击重试".to_string(),
            ],
            true,
        )
    };

    ConnectionDiagnostic {
        category,
        code,
        stage: stage.to_string(),
        summary,
        detail,
        suggestions,
        retryable,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseUriRequest {
    pub raw_uri: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CredentialInputKind {
    DatabasePassword,
    SshKey,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialInput {
    pub provided: bool,
    pub kind: CredentialInputKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedConnection {
    pub engine: EngineKind,
    pub username: Option<String>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database: String,
    pub use_tls: bool,
    pub credential_input: CredentialInput,
}

/// Strictly decodes a percent-encoded URI segment without ever echoing raw input in errors.
fn percent_decode_segment(input: &str, segment_name: &'static str) -> Result<String, ApiError> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(ApiError::new(
                    ErrorCode::InvalidUri,
                    format!("invalid percent-encoding in {segment_name} segment"),
                ));
            }
            let hi = hex_val(bytes[i + 1]).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::InvalidUri,
                    format!("invalid percent-encoding in {segment_name} segment"),
                )
            })?;
            let lo = hex_val(bytes[i + 2]).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::InvalidUri,
                    format!("invalid percent-encoding in {segment_name} segment"),
                )
            })?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| {
        ApiError::new(
            ErrorCode::InvalidUri,
            format!("invalid UTF-8 sequence in {segment_name} segment"),
        )
    })
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Parses SQLite / PostgreSQL / MySQL connection URIs safely.
/// - Decodes each segment independently and fails closed with `INVALID_URI` on malformed `%`.
/// - Supports IPv6 `[::1]:port`, Windows SQLite drive paths (`sqlite:///C:/...`, `sqlite://C:/...`), and TLS query options.
/// - NEVER echoes passwords or raw URI fragments in error messages or `ParsedConnection`.
pub fn parse_connection_uri(req: &ParseUriRequest) -> Result<ParsedConnection, ApiError> {
    let raw = req.raw_uri.trim();
    if raw.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidUri,
            "connection URI must not be empty",
        ));
    }

    let (scheme_raw, rest) = raw
        .split_once(':')
        .ok_or_else(|| ApiError::new(ErrorCode::InvalidUri, "missing scheme in connection URI"))?;
    let scheme = scheme_raw.to_ascii_lowercase();

    match scheme.as_str() {
        "sqlite" | "sqlite3" => parse_sqlite_uri(rest),
        "postgres" | "postgresql" => parse_network_uri(EngineKind::Postgres, 5432, false, rest),
        "mysql" => parse_network_uri(EngineKind::Mysql, 3306, false, rest),
        "mysqls" => parse_network_uri(EngineKind::Mysql, 3306, true, rest),
        _ => Err(ApiError::new(
            ErrorCode::InvalidUri,
            "unsupported URI scheme (expected sqlite, postgres, postgresql, or mysql)",
        )),
    }
}

fn parse_sqlite_uri(after_colon: &str) -> Result<ParsedConnection, ApiError> {
    let (path_part, query_part) = match after_colon.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (after_colon, None),
    };

    if let Some(q) = query_part {
        validate_query_params(q)?;
    }

    // Handle sqlite:///C:/foo.db, sqlite://C:/foo.db, sqlite:///var/foo.db, sqlite:./foo.db, sqlite::memory:
    let raw_path = if let Some(stripped) = path_part.strip_prefix("///") {
        // Windows drive letter path `/C:/...` -> `C:/...`; POSIX keeps leading `/`
        if is_windows_drive_path(stripped) {
            stripped.to_string()
        } else {
            format!("/{stripped}")
        }
    } else if let Some(stripped) = path_part.strip_prefix("//") {
        if let Some(after_localhost) = stripped.strip_prefix("localhost/") {
            if is_windows_drive_path(after_localhost) {
                after_localhost.to_string()
            } else {
                format!("/{after_localhost}")
            }
        } else {
            stripped.to_string()
        }
    } else {
        path_part.to_string()
    };

    let decoded = percent_decode_segment(&raw_path, "path")?;
    let database = decoded.trim().to_string();
    if database.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidUri,
            "sqlite URI missing database file path",
        ));
    }

    Ok(ParsedConnection {
        engine: EngineKind::Sqlite,
        username: None,
        host: None,
        port: None,
        database,
        use_tls: false,
        credential_input: CredentialInput {
            provided: false,
            kind: CredentialInputKind::None,
        },
    })
}

fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn parse_network_uri(
    engine: EngineKind,
    default_port: u16,
    default_tls: bool,
    after_colon: &str,
) -> Result<ParsedConnection, ApiError> {
    let after_slashes = after_colon.strip_prefix("//").ok_or_else(|| {
        ApiError::new(
            ErrorCode::InvalidUri,
            "network URI must start with scheme://",
        )
    })?;

    // Split optional query first
    let (before_query, query_opt) = match after_slashes.split_once('?') {
        Some((head, q)) => (head, Some(q)),
        None => (after_slashes, None),
    };

    // Split authority and database path
    let (authority, path_raw) = match before_query.split_once('/') {
        Some((auth, path)) => (auth, path),
        None => (before_query, ""),
    };

    if authority.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidUri,
            "missing host authority in connection URI",
        ));
    }

    // Split optional userinfo@hostport using rsplit_once so '@' inside password isn't misread if unencoded,
    // while still decoding user and password segments strictly.
    let (userinfo_opt, hostport) = match authority.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, authority),
    };

    let mut username = None;
    let mut password_provided = false;
    if let Some(userinfo) = userinfo_opt {
        match userinfo.split_once(':') {
            Some((u_raw, p_raw)) => {
                let u = percent_decode_segment(u_raw, "username")?;
                // Validate password percent-encoding without retaining or echoing plaintext password
                let p_decoded = percent_decode_segment(p_raw, "password")?;
                password_provided = !p_decoded.is_empty();
                drop(p_decoded);
                if !u.is_empty() {
                    username = Some(u);
                }
            }
            None => {
                let u = percent_decode_segment(userinfo, "username")?;
                if !u.is_empty() {
                    username = Some(u);
                }
            }
        }
    }

    let (host, port) = parse_host_port(hostport, default_port)?;
    let database = percent_decode_segment(path_raw, "database")?;

    let mut use_tls = default_tls;
    if let Some(q) = query_opt {
        let params = validate_query_params(q)?;
        for (k, v) in params {
            let kl = k.to_ascii_lowercase();
            let vl = v.to_ascii_lowercase();
            if matches!(kl.as_str(), "sslmode" | "ssl-mode") {
                use_tls = matches!(
                    vl.as_str(),
                    "require"
                        | "required"
                        | "verify-ca"
                        | "verify-full"
                        | "verify_ca"
                        | "verify_identity"
                );
            } else if matches!(kl.as_str(), "ssl" | "tls") {
                use_tls = matches!(vl.as_str(), "1" | "true" | "required" | "require");
            }
        }
    }

    Ok(ParsedConnection {
        engine,
        username,
        host: Some(host),
        port: Some(port),
        database,
        use_tls,
        credential_input: CredentialInput {
            provided: password_provided,
            kind: if password_provided {
                CredentialInputKind::DatabasePassword
            } else {
                CredentialInputKind::None
            },
        },
    })
}

fn parse_host_port(hostport: &str, default_port: u16) -> Result<(String, u16), ApiError> {
    if hostport.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidUri,
            "missing host in connection URI",
        ));
    }

    // IPv6 bracketed host: [::1] or [::1]:5432
    if let Some(after_open) = hostport.strip_prefix('[') {
        let (ipv6_raw, remainder) = after_open.split_once(']').ok_or_else(|| {
            ApiError::new(
                ErrorCode::InvalidUri,
                "unterminated IPv6 host bracket in connection URI",
            )
        })?;
        if ipv6_raw.trim().is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidUri,
                "empty IPv6 host in connection URI",
            ));
        }
        let port = if remainder.is_empty() {
            default_port
        } else if let Some(port_str) = remainder.strip_prefix(':') {
            parse_port(port_str)?
        } else {
            return Err(ApiError::new(
                ErrorCode::InvalidUri,
                "unexpected characters after IPv6 host bracket",
            ));
        };
        return Ok((ipv6_raw.to_string(), port));
    }

    // IPv4 or hostname with optional :port
    if let Some((host_raw, port_str)) = hostport.rsplit_once(':') {
        if host_raw.contains(':') {
            return Err(ApiError::new(
                ErrorCode::InvalidUri,
                "unbracketed IPv6 address must be wrapped in [...]",
            ));
        }
        let host = percent_decode_segment(host_raw, "host")?;
        if host.trim().is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidUri,
                "empty host in connection URI",
            ));
        }
        let port = parse_port(port_str)?;
        Ok((host, port))
    } else {
        let host = percent_decode_segment(hostport, "host")?;
        if host.trim().is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidUri,
                "empty host in connection URI",
            ));
        }
        Ok((host, default_port))
    }
}

fn parse_port(port_str: &str) -> Result<u16, ApiError> {
    let port: u16 = port_str.parse().map_err(|_| {
        ApiError::new(
            ErrorCode::InvalidUri,
            "invalid port number in connection URI",
        )
    })?;
    if port == 0 {
        return Err(ApiError::new(
            ErrorCode::InvalidUri,
            "port number must be between 1 and 65535",
        ));
    }
    Ok(port)
}

fn validate_query_params(query: &str) -> Result<Vec<(String, String)>, ApiError> {
    let mut out = Vec::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k_raw, v_raw) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        let k = percent_decode_segment(k_raw, "query key")?;
        let v = percent_decode_segment(v_raw, "query value")?;
        out.push((k, v));
    }
    Ok(out)
}
