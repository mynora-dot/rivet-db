use crate::api::connection::{
    classify_connection_error, parse_connection_uri, validate_schema_identifier,
    CatalogDiscoveryResponse, ConnectionTestResult, DiagnosticStep, ParseUriRequest,
    ParsedConnection, PickFileRequest, PickFileResponse, ProxyConfig, SshConfig, TlsConfig,
};
use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::drivers::lease::{
    ConnectionOrgMetadata, ConnectionRegistry, ConnectionState, ConnectionSummary,
};
use crate::drivers::mysql::MysqlDriver;
use crate::drivers::postgres::PostgresDriver;
use crate::drivers::redis::RedisWorkbenchRegistry;
use crate::drivers::sqlite::SqliteDriver;
use crate::drivers::{
    ConnectionGeneration, ConnectionLease, DriverConnectionConfig, EngineDriver, EngineKind,
    PingInfo, ResolvedDriverSecrets, RivetDriver, SchemaSnapshot,
};
use crate::security::audit::{
    hash_audit_field, redact_log_message, AuditAction, AuditRecordInput, AuditSink, AuditStatus,
};
use crate::security::capability::{
    CapabilityScope, CapabilityStore, ReauthToken, UnlockProdRequest, UnlockRequest,
    WriteCapabilityResponse, MAX_CAPABILITY_TTL,
};
use crate::security::keyring::{CredentialKind, CredentialRef, CredentialStore, SecretBytes};
use crate::security::sql_guard::QualifiedName;
use crate::storage::audit_store::SqliteAuditStore;
use crate::storage::dialog::pick_native_file;
use crate::storage::meta::{ConnectionRecord, Environment, MetaStore, NewConnectionRecord};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{State, WebviewWindow};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateConnectionRequest {
    pub name: String,
    pub engine: EngineKind,
    pub environment: Environment,
    #[serde(default)]
    pub group_name: Option<String>,
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub sort_order: Option<i64>,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    pub database: String,
    #[serde(default)]
    pub default_schema: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    /// Secret password sent transiently over IPC; stored ONLY in OS Keyring, never in `rivet_meta.db`.
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub use_tls: bool,
    #[serde(default)]
    pub tls: Option<TlsConfig>,
    #[serde(default)]
    pub ssh: Option<SshConfig>,
    #[serde(default)]
    pub proxy: Option<ProxyConfig>,
    #[serde(default)]
    pub tls_client_key_pem: Option<String>,
    #[serde(default)]
    pub import_tls_key_from_path: bool,
    #[serde(default)]
    pub ssh_password: Option<String>,
    #[serde(default)]
    pub ssh_private_key_pem: Option<String>,
    #[serde(default)]
    pub ssh_passphrase: Option<String>,
    #[serde(default)]
    pub import_ssh_key_from_path: bool,
    #[serde(default)]
    pub proxy_password: Option<String>,
    /// When duplicating an existing connection, allows cloning Keyring secrets without re-entering them.
    #[serde(default)]
    pub source_conn_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConnectionRequest {
    pub conn_id: String,
    pub generation: u64,
    pub name: String,
    pub engine: EngineKind,
    pub environment: Environment,
    #[serde(default)]
    pub group_name: Option<String>,
    #[serde(default)]
    pub favorite: Option<bool>,
    #[serde(default)]
    pub sort_order: Option<i64>,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    pub database: String,
    #[serde(default)]
    pub default_schema: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    /// Optional new password; if omitted/empty on remote engine, existing Keyring password is preserved.
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub use_tls: bool,
    #[serde(default)]
    pub tls: Option<TlsConfig>,
    #[serde(default)]
    pub ssh: Option<SshConfig>,
    #[serde(default)]
    pub proxy: Option<ProxyConfig>,
    #[serde(default)]
    pub tls_client_key_pem: Option<String>,
    #[serde(default)]
    pub import_tls_key_from_path: bool,
    #[serde(default)]
    pub ssh_password: Option<String>,
    #[serde(default)]
    pub ssh_private_key_pem: Option<String>,
    #[serde(default)]
    pub ssh_passphrase: Option<String>,
    #[serde(default)]
    pub import_ssh_key_from_path: bool,
    #[serde(default)]
    pub proxy_password: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestConnectionRequest {
    #[serde(default)]
    pub conn_id: Option<String>,
    pub engine: EngineKind,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    pub database: String,
    #[serde(default)]
    pub default_schema: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub use_tls: bool,
    #[serde(default)]
    pub tls: Option<TlsConfig>,
    #[serde(default)]
    pub ssh: Option<SshConfig>,
    #[serde(default)]
    pub proxy: Option<ProxyConfig>,
    #[serde(default)]
    pub tls_client_key_pem: Option<String>,
    #[serde(default)]
    pub ssh_password: Option<String>,
    #[serde(default)]
    pub ssh_private_key_pem: Option<String>,
    #[serde(default)]
    pub ssh_passphrase: Option<String>,
    #[serde(default)]
    pub proxy_password: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconnectConnectionRequest {
    pub conn_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateConnectionRequest {
    pub conn_id: String,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConnectionMetaRequest {
    pub conn_id: String,
    #[serde(default)]
    pub group_name: Option<String>,
    pub favorite: bool,
    #[serde(default)]
    pub sort_order: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReorderConnectionsRequest {
    pub ordered_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteConnectionRequest {
    pub conn_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionLeaseRequest {
    pub conn_id: String,
    pub generation: u64,
}

fn normalize_opt_str(s: Option<String>) -> Option<String> {
    s.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn resolve_tls(tls: Option<TlsConfig>, use_tls: bool) -> TlsConfig {
    match tls {
        Some(mut cfg) => {
            if use_tls && !cfg.enabled {
                cfg.enabled = true;
            }
            cfg
        }
        None => TlsConfig::from_legacy_flag(use_tls),
    }
}

fn get_keyring_secret(
    credentials: &dyn CredentialStore,
    kind: CredentialKind,
    cref_str: Option<&str>,
) -> Option<SecretBytes> {
    let raw = cref_str?.trim();
    if raw.is_empty() {
        return None;
    }
    let cref = CredentialRef::parse(raw).ok()?;
    credentials.get(kind, &cref).ok().filter(|s| !s.is_empty())
}

fn put_keyring_secret(
    credentials: &dyn CredentialStore,
    kind: CredentialKind,
    id_suffix: &str,
    secret: SecretBytes,
) -> Result<CredentialRef, ApiError> {
    let cref = CredentialRef::new(kind, id_suffix).map_err(ApiError::from)?;
    credentials
        .put(kind, &cref, secret)
        .map_err(ApiError::from)?;
    Ok(cref)
}

fn delete_keyring_ref(
    credentials: &dyn CredentialStore,
    kind: CredentialKind,
    cref_str: Option<&str>,
) {
    if let Some(raw) = cref_str {
        if let Ok(cref) = CredentialRef::parse(raw) {
            let _ = credentials.delete(kind, &cref);
        }
    }
}

fn read_secret_file(path: &str, label: &str) -> Result<SecretBytes, ApiError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            format!("{label} path must not be empty"),
        ));
    }
    let bytes = std::fs::read(trimmed).map_err(|e| {
        ApiError::new(
            ErrorCode::FileNotFound,
            format!("failed to read {label} '{trimmed}': {e}"),
        )
    })?;
    if bytes.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            format!("{label} file is empty"),
        ));
    }
    Ok(SecretBytes::new(bytes))
}

/// Loads all Keyring-backed secrets referenced by a persisted `ConnectionRecord`.
pub fn load_secrets_for_record(
    credentials: &dyn CredentialStore,
    rec: &ConnectionRecord,
) -> ResolvedDriverSecrets {
    let tls = TlsConfig::from_json_compat(&rec.tls_config_json);
    let ssh = SshConfig::from_json_compat(&rec.ssh_config_json);
    let proxy = ProxyConfig::from_json_compat(&rec.proxy_config_json);
    ResolvedDriverSecrets {
        db_password: get_keyring_secret(
            credentials,
            CredentialKind::DatabasePassword,
            rec.credential_ref.as_deref(),
        ),
        tls_client_key_pem: get_keyring_secret(
            credentials,
            CredentialKind::TlsClientKey,
            tls.client_key_ref.as_deref(),
        ),
        ssh_password: get_keyring_secret(
            credentials,
            CredentialKind::SshPassword,
            ssh.secret_ref.as_deref(),
        ),
        ssh_private_key_pem: get_keyring_secret(
            credentials,
            CredentialKind::SshPrivateKey,
            ssh.key_ref.as_deref(),
        ),
        ssh_passphrase: get_keyring_secret(
            credentials,
            CredentialKind::SshPassphrase,
            ssh.pass_ref.as_deref(),
        ),
        proxy_password: get_keyring_secret(
            credentials,
            CredentialKind::ProxyPassword,
            proxy.auth_ref.as_deref(),
        ),
    }
}

pub fn build_remote_ephemeral_uri(
    engine: EngineKind,
    host: Option<&str>,
    port: Option<u16>,
    database: &str,
    username: Option<&str>,
    password: Option<&str>,
    use_tls: bool,
) -> Result<Option<String>, ApiError> {
    if !matches!(engine, EngineKind::Postgres | EngineKind::Mysql) {
        return Ok(None);
    }
    let host = host.filter(|h| !h.trim().is_empty()).ok_or_else(|| {
        ApiError::new(
            ErrorCode::InvalidRequest,
            "host is required for PostgreSQL/MySQL connections",
        )
    })?;
    let port = port.unwrap_or(match engine {
        EngineKind::Postgres => 5432,
        EngineKind::Mysql => 3306,
        EngineKind::Sqlite => 0,
    });
    let user = username.unwrap_or("");
    let pwd = password.unwrap_or("");
    let scheme = match engine {
        EngineKind::Postgres => "postgres",
        EngineKind::Mysql => "mysql",
        EngineKind::Sqlite => unreachable!(),
    };
    let auth = if !user.is_empty() {
        if !pwd.is_empty() {
            format!("{user}:{pwd}@")
        } else {
            format!("{user}@")
        }
    } else {
        String::new()
    };
    let tls_query = if use_tls {
        match engine {
            EngineKind::Postgres => "?sslmode=require",
            EngineKind::Mysql => "?ssl-mode=REQUIRED",
            EngineKind::Sqlite => "",
        }
    } else {
        ""
    };
    Ok(Some(format!(
        "{scheme}://{auth}{host}:{port}/{database}{tls_query}"
    )))
}

async fn connect_driver(cfg: DriverConnectionConfig) -> Result<Arc<EngineDriver>, ApiError> {
    match cfg.engine {
        EngineKind::Sqlite => {
            let d = SqliteDriver::new();
            d.connect(cfg).await.map_err(ApiError::from)?;
            Ok(Arc::new(EngineDriver::Sqlite(d)))
        }
        EngineKind::Postgres => {
            let d = PostgresDriver::new();
            d.connect(cfg).await.map_err(ApiError::from)?;
            Ok(Arc::new(EngineDriver::Postgres(d)))
        }
        EngineKind::Mysql => {
            let d = MysqlDriver::new();
            d.connect(cfg).await.map_err(ApiError::from)?;
            Ok(Arc::new(EngineDriver::Mysql(d)))
        }
    }
}

fn cleanup_all_keyring_refs(
    credentials: &dyn CredentialStore,
    credential_ref: Option<&str>,
    tls: &TlsConfig,
    ssh: &SshConfig,
    proxy: &ProxyConfig,
) {
    delete_keyring_ref(
        credentials,
        CredentialKind::DatabasePassword,
        credential_ref,
    );
    delete_keyring_ref(
        credentials,
        CredentialKind::TlsClientKey,
        tls.client_key_ref.as_deref(),
    );
    delete_keyring_ref(
        credentials,
        CredentialKind::SshPrivateKey,
        ssh.key_ref.as_deref(),
    );
    delete_keyring_ref(
        credentials,
        CredentialKind::SshPassphrase,
        ssh.pass_ref.as_deref(),
    );
    delete_keyring_ref(
        credentials,
        CredentialKind::SshPassword,
        ssh.secret_ref.as_deref(),
    );
    delete_keyring_ref(
        credentials,
        CredentialKind::ProxyPassword,
        proxy.auth_ref.as_deref(),
    );
}

#[tauri::command]
pub fn connection_parse_uri(request: ParseUriRequest) -> Result<ParsedConnection, ApiError> {
    parse_connection_uri(&request)
}

#[tauri::command]
pub fn connection_list(
    registry: State<'_, Arc<ConnectionRegistry>>,
) -> Result<Vec<ConnectionSummary>, ApiError> {
    Ok(registry.list_connections())
}

#[tauri::command]
pub async fn connection_pick_file(request: PickFileRequest) -> Result<PickFileResponse, ApiError> {
    tokio::task::spawn_blocking(move || pick_native_file(request))
        .await
        .map_err(|e| ApiError::new(ErrorCode::Internal, format!("file dialog task failed: {e}")))?
}

/// Core testable connection diagnostics flow (does NOT mutate `rivet_meta.db` or `ConnectionRegistry`).
/// Normalizes the `database` parameter according to engine protocol semantics:
/// - SQLite requires a non-empty file path (or `:memory:`).
/// - PostgreSQL defaults an empty initial database to `"postgres"` (matching Navicat).
/// - MySQL permits an empty database string to connect at the server/instance level.
pub(crate) fn normalize_connection_database(
    engine: EngineKind,
    raw: &str,
) -> Result<String, ApiError> {
    let trimmed = raw.trim();
    match engine {
        EngineKind::Sqlite => {
            if trimmed.is_empty() {
                return Err(ApiError::new(
                    ErrorCode::InvalidRequest,
                    "SQLite file path must not be empty",
                ));
            }
            Ok(trimmed.to_string())
        }
        EngineKind::Postgres => {
            if trimmed.is_empty() {
                Ok("postgres".to_string())
            } else {
                Ok(trimmed.to_string())
            }
        }
        EngineKind::Mysql => Ok(trimmed.to_string()),
    }
}

pub async fn test_connection_with_stores(
    meta: &MetaStore,
    credentials: &dyn CredentialStore,
    request: TestConnectionRequest,
) -> Result<ConnectionTestResult, ApiError> {
    let total_t0 = Instant::now();
    let mut steps: Vec<DiagnosticStep> = Vec::new();
    let default_schema = normalize_opt_str(request.default_schema);
    let tls = resolve_tls(request.tls, request.use_tls);
    let ssh = request.ssh.unwrap_or_default();
    let proxy = request.proxy.unwrap_or_default();

    // Step 1: Configuration validation
    let val_t0 = Instant::now();
    let validate_res = (|| -> Result<String, ApiError> {
        let database = normalize_connection_database(request.engine, &request.database)?;
        if matches!(request.engine, EngineKind::Postgres | EngineKind::Mysql)
            && request.host.as_deref().is_none_or(|h| h.trim().is_empty())
        {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "host is required for PostgreSQL/MySQL connections",
            ));
        }
        if let Some(ref s) = default_schema {
            validate_schema_identifier(s)?;
        }
        tls.validate()?;
        ssh.validate()?;
        proxy.validate()?;
        Ok(database)
    })();
    let database = match validate_res {
        Ok(db) => db,
        Err(err) => {
            let diag = classify_connection_error("validate", &err.message, request.engine);
            steps.push(DiagnosticStep {
                stage: "validate".into(),
                ok: false,
                latency_ms: val_t0.elapsed().as_millis() as u64,
                message: diag.summary.clone(),
            });
            return Ok(ConnectionTestResult {
                ok: false,
                latency_ms: total_t0.elapsed().as_millis() as u64,
                server_version: None,
                databases: Vec::new(),
                schemas: Vec::new(),
                steps,
                diagnostic: Some(diag),
            });
        }
    };
    steps.push(DiagnosticStep {
        stage: "validate".into(),
        ok: true,
        latency_ms: val_t0.elapsed().as_millis() as u64,
        message: "配置校验通过".into(),
    });

    // Resolve transient secrets (explicit inputs override existing Keyring entries when conn_id is set)
    let mut secrets = if let Some(ref cid) = request.conn_id {
        if let Ok(rec) = meta.get_connection(cid) {
            load_secrets_for_record(credentials, &rec)
        } else {
            ResolvedDriverSecrets::default()
        }
    } else {
        ResolvedDriverSecrets::default()
    };

    if let Some(p) = request.password.filter(|s| !s.is_empty()) {
        secrets.db_password = Some(SecretBytes::from_utf8(p));
    }
    if let Some(k) = request.tls_client_key_pem.filter(|s| !s.is_empty()) {
        secrets.tls_client_key_pem = Some(SecretBytes::from_utf8(k));
    }
    if let Some(p) = request.ssh_password.filter(|s| !s.is_empty()) {
        secrets.ssh_password = Some(SecretBytes::from_utf8(p));
    }
    if let Some(k) = request.ssh_private_key_pem.filter(|s| !s.is_empty()) {
        secrets.ssh_private_key_pem = Some(SecretBytes::from_utf8(k));
    }
    if let Some(pp) = request.ssh_passphrase.filter(|s| !s.is_empty()) {
        secrets.ssh_passphrase = Some(SecretBytes::from_utf8(pp));
    }
    if let Some(pp) = request.proxy_password.filter(|s| !s.is_empty()) {
        secrets.proxy_password = Some(SecretBytes::from_utf8(pp));
    }

    // Step 2: Connect driver (including Proxy/SSH tunnel & TLS handshake when enabled)
    let conn_t0 = Instant::now();
    let probe_id = format!("probe-{}", Uuid::new_v4());
    let cfg = DriverConnectionConfig {
        conn_id: probe_id.clone(),
        engine: request.engine,
        host: normalize_opt_str(request.host),
        port: request.port,
        database,
        default_schema,
        username: normalize_opt_str(request.username),
        credential_ref: None,
        ephemeral_uri: None,
        read_only: request.read_only,
        tls,
        ssh,
        proxy,
        resolved_secrets: secrets,
    };

    let driver = match connect_driver(cfg).await {
        Ok(d) => {
            steps.push(DiagnosticStep {
                stage: "connect".into(),
                ok: true,
                latency_ms: conn_t0.elapsed().as_millis() as u64,
                message: "驱动与传输层连接成功".into(),
            });
            d
        }
        Err(err) => {
            let stage = match err.code {
                ErrorCode::SshTunnelFailed => "ssh_tunnel",
                ErrorCode::ProxyFailed => "proxy",
                ErrorCode::TlsConfigInvalid => "tls",
                _ => "connect",
            };
            let diag = classify_connection_error(stage, &err.message, request.engine);
            steps.push(DiagnosticStep {
                stage: stage.into(),
                ok: false,
                latency_ms: conn_t0.elapsed().as_millis() as u64,
                message: diag.summary.clone(),
            });
            return Ok(ConnectionTestResult {
                ok: false,
                latency_ms: total_t0.elapsed().as_millis() as u64,
                server_version: None,
                databases: Vec::new(),
                schemas: Vec::new(),
                steps,
                diagnostic: Some(diag),
            });
        }
    };

    let probe_lease = ConnectionLease {
        conn_id: probe_id,
        generation: ConnectionGeneration(1),
    };

    // Step 3: Ping server
    let ping_t0 = Instant::now();
    let ping_info = match driver.as_driver().ping(probe_lease.clone()).await {
        Ok(info) => {
            steps.push(DiagnosticStep {
                stage: "ping".into(),
                ok: true,
                latency_ms: ping_t0.elapsed().as_millis() as u64,
                message: info.server_version.clone(),
            });
            info
        }
        Err(err) => {
            let _ = driver.as_driver().disconnect(probe_lease).await;
            let diag = classify_connection_error("ping", &err.to_string(), request.engine);
            steps.push(DiagnosticStep {
                stage: "ping".into(),
                ok: false,
                latency_ms: ping_t0.elapsed().as_millis() as u64,
                message: diag.summary.clone(),
            });
            return Ok(ConnectionTestResult {
                ok: false,
                latency_ms: total_t0.elapsed().as_millis() as u64,
                server_version: None,
                databases: Vec::new(),
                schemas: Vec::new(),
                steps,
                diagnostic: Some(diag),
            });
        }
    };

    // Step 4: Best-effort catalog discovery (databases / schemas)
    let cat_t0 = Instant::now();
    let (databases, schemas) = match driver.discover_catalog(&probe_lease).await {
        Ok(cat) => {
            steps.push(DiagnosticStep {
                stage: "catalog".into(),
                ok: true,
                latency_ms: cat_t0.elapsed().as_millis() as u64,
                message: format!(
                    "已发现 {} 个数据库, {} 个 Schema",
                    cat.databases.len(),
                    cat.schemas.len()
                ),
            });
            (cat.databases, cat.schemas)
        }
        Err(err) => {
            steps.push(DiagnosticStep {
                stage: "catalog".into(),
                ok: false,
                latency_ms: cat_t0.elapsed().as_millis() as u64,
                message: format!("目录发现跳过: {}", redact_log_message(&err.to_string())),
            });
            (Vec::new(), Vec::new())
        }
    };

    let _ = driver.as_driver().disconnect(probe_lease).await;

    Ok(ConnectionTestResult {
        ok: true,
        latency_ms: total_t0.elapsed().as_millis() as u64,
        server_version: Some(ping_info.server_version),
        databases,
        schemas,
        steps,
        diagnostic: None,
    })
}

#[tauri::command]
pub async fn connection_test(
    meta: State<'_, Arc<MetaStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: TestConnectionRequest,
) -> Result<ConnectionTestResult, ApiError> {
    test_connection_with_stores(&meta, credentials.as_ref(), request).await
}

/// Core testable connection creation flow enforcing Keyring-only secrets, live validation,
/// PROD read-only invariant, and atomic rollback on metadata write failure.
pub async fn create_connection_with_stores(
    registry: &ConnectionRegistry,
    meta: &MetaStore,
    credentials: &dyn CredentialStore,
    request: CreateConnectionRequest,
) -> Result<ConnectionSummary, ApiError> {
    let name = request.name.trim().to_string();
    if name.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "connection name must not be empty",
        ));
    }
    let database = normalize_connection_database(request.engine, &request.database)?;
    if matches!(request.engine, EngineKind::Postgres | EngineKind::Mysql)
        && request.host.as_deref().is_none_or(|h| h.trim().is_empty())
    {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "host is required for PostgreSQL/MySQL connections",
        ));
    }

    let default_schema = normalize_opt_str(request.default_schema);
    if let Some(ref s) = default_schema {
        validate_schema_identifier(s)?;
    }

    let group_name = normalize_opt_str(request.group_name);
    let mut tls = resolve_tls(request.tls, request.use_tls);
    let mut ssh = request.ssh.unwrap_or_default();
    let mut proxy = request.proxy.unwrap_or_default();
    tls.validate()?;
    ssh.validate()?;
    proxy.validate()?;

    // Security invariant: PROD connections ALWAYS force read_only = true regardless of UI toggle
    let effective_read_only = if request.environment == Environment::Prod {
        true
    } else {
        request.read_only
    };

    let conn_id = Uuid::new_v4().to_string();
    let source_secrets = request
        .source_conn_id
        .as_deref()
        .and_then(|sid| meta.get_connection(sid).ok())
        .map(|rec| load_secrets_for_record(credentials, &rec))
        .unwrap_or_default();

    // Resolve all transient secrets (explicit inputs > optional path import > cloned source Keyring)
    let db_pwd_secret = request
        .password
        .filter(|s| !s.is_empty())
        .map(SecretBytes::from_utf8)
        .or(source_secrets.db_password);
    let tls_key_secret = if let Some(pem) = request.tls_client_key_pem.filter(|s| !s.is_empty()) {
        Some(SecretBytes::from_utf8(pem))
    } else if request.import_tls_key_from_path {
        if let Some(ref kp) = tls.client_key_path {
            Some(read_secret_file(kp, "TLS client key")?)
        } else {
            source_secrets.tls_client_key_pem
        }
    } else {
        source_secrets.tls_client_key_pem
    };
    let ssh_pwd_secret = request
        .ssh_password
        .filter(|s| !s.is_empty())
        .map(SecretBytes::from_utf8)
        .or(source_secrets.ssh_password);
    let ssh_key_secret = if let Some(pem) = request.ssh_private_key_pem.filter(|s| !s.is_empty()) {
        Some(SecretBytes::from_utf8(pem))
    } else if request.import_ssh_key_from_path {
        if let Some(ref kp) = ssh.key_file_path {
            Some(read_secret_file(kp, "SSH private key")?)
        } else {
            source_secrets.ssh_private_key_pem
        }
    } else {
        source_secrets.ssh_private_key_pem
    };
    let ssh_passphrase_secret = request
        .ssh_passphrase
        .filter(|s| !s.is_empty())
        .map(SecretBytes::from_utf8)
        .or(source_secrets.ssh_passphrase);
    let proxy_pwd_secret = request
        .proxy_password
        .filter(|s| !s.is_empty())
        .map(SecretBytes::from_utf8)
        .or(source_secrets.proxy_password);

    let needs_keyring = db_pwd_secret.is_some()
        || tls_key_secret.is_some()
        || ssh_pwd_secret.is_some()
        || ssh_key_secret.is_some()
        || ssh_passphrase_secret.is_some()
        || proxy_pwd_secret.is_some();
    if needs_keyring {
        credentials.health_check().map_err(ApiError::from)?;
    }

    // Clear plaintext file path if we imported key into Keyring
    if request.import_tls_key_from_path && tls_key_secret.is_some() {
        tls.client_key_path = None;
    }
    if request.import_ssh_key_from_path && ssh_key_secret.is_some() {
        ssh.key_file_path = None;
        ssh.auth_method = crate::api::connection::SshAuthMethod::KeyringPem;
    }

    // R2-06: Connect & validate live driver FIRST so failed attempts leave ZERO orphan rows/secrets
    let connect_cfg = DriverConnectionConfig {
        conn_id: conn_id.clone(),
        engine: request.engine,
        host: normalize_opt_str(request.host),
        port: request.port,
        database: database.clone(),
        default_schema: default_schema.clone(),
        username: normalize_opt_str(request.username),
        credential_ref: None,
        ephemeral_uri: None,
        read_only: effective_read_only,
        tls: tls.clone(),
        ssh: ssh.clone(),
        proxy: proxy.clone(),
        resolved_secrets: ResolvedDriverSecrets {
            db_password: db_pwd_secret.clone(),
            tls_client_key_pem: tls_key_secret.clone(),
            ssh_password: ssh_pwd_secret.clone(),
            ssh_private_key_pem: ssh_key_secret.clone(),
            ssh_passphrase: ssh_passphrase_secret.clone(),
            proxy_password: proxy_pwd_secret.clone(),
        },
    };

    let driver = connect_driver(connect_cfg.clone()).await?;

    // Persist secrets strictly in OS Keyring; rollback all saved entries on failure
    let mut stored_refs: Vec<(CredentialKind, CredentialRef)> = Vec::new();
    let persist_res: Result<Option<String>, ApiError> = (|| {
        let mut cred_ref_str = None;
        if let Some(sec) = db_pwd_secret {
            let r = put_keyring_secret(
                credentials,
                CredentialKind::DatabasePassword,
                &format!("conn-{conn_id}"),
                sec,
            )?;
            cred_ref_str = Some(r.0.clone());
            stored_refs.push((CredentialKind::DatabasePassword, r));
        }
        if let Some(sec) = tls_key_secret {
            let r = put_keyring_secret(
                credentials,
                CredentialKind::TlsClientKey,
                &format!("tls-{conn_id}"),
                sec,
            )?;
            tls.client_key_ref = Some(r.0.clone());
            stored_refs.push((CredentialKind::TlsClientKey, r));
        }
        if let Some(sec) = ssh_pwd_secret {
            let r = put_keyring_secret(
                credentials,
                CredentialKind::SshPassword,
                &format!("ssh-pwd-{conn_id}"),
                sec,
            )?;
            ssh.secret_ref = Some(r.0.clone());
            stored_refs.push((CredentialKind::SshPassword, r));
        }
        if let Some(sec) = ssh_key_secret {
            let r = put_keyring_secret(
                credentials,
                CredentialKind::SshPrivateKey,
                &format!("ssh-key-{conn_id}"),
                sec,
            )?;
            ssh.key_ref = Some(r.0.clone());
            stored_refs.push((CredentialKind::SshPrivateKey, r));
        }
        if let Some(sec) = ssh_passphrase_secret {
            let r = put_keyring_secret(
                credentials,
                CredentialKind::SshPassphrase,
                &format!("ssh-pass-{conn_id}"),
                sec,
            )?;
            ssh.pass_ref = Some(r.0.clone());
            stored_refs.push((CredentialKind::SshPassphrase, r));
        }
        if let Some(sec) = proxy_pwd_secret {
            let r = put_keyring_secret(
                credentials,
                CredentialKind::ProxyPassword,
                &format!("proxy-{conn_id}"),
                sec,
            )?;
            proxy.auth_ref = Some(r.0.clone());
            stored_refs.push((CredentialKind::ProxyPassword, r));
        }
        Ok(cred_ref_str)
    })();

    let credential_ref = match persist_res {
        Ok(r) => r,
        Err(err) => {
            for (kind, r) in stored_refs {
                let _ = credentials.delete(kind, &r);
            }
            let _ = driver
                .as_driver()
                .disconnect(ConnectionLease {
                    conn_id,
                    generation: ConnectionGeneration(1),
                })
                .await;
            return Err(err);
        }
    };

    let sort_order = request
        .sort_order
        .unwrap_or_else(|| meta.list_connections().map(|v| v.len() as i64).unwrap_or(0));

    let tls_json = tls.to_meta_json()?;
    let ssh_json = ssh.to_meta_json()?;
    let proxy_json = proxy.to_meta_json()?;

    let saved = match meta.ensure_connection_with_id(
        &conn_id,
        NewConnectionRecord {
            name,
            engine: request.engine,
            environment: request.environment,
            group_name: group_name.clone(),
            default_schema: default_schema.clone(),
            favorite: request.favorite,
            sort_order,
            host: connect_cfg.host.clone(),
            port: connect_cfg.port,
            database_name: database,
            username: connect_cfg.username.clone(),
            credential_ref: credential_ref.clone(),
            tls_config_json: tls_json,
            ssh_config_json: ssh_json,
            proxy_config_json: proxy_json,
            readonly_default: effective_read_only,
        },
    ) {
        Ok(rec) => rec,
        Err(err) => {
            for (kind, r) in stored_refs {
                let _ = credentials.delete(kind, &r);
            }
            let _ = driver
                .as_driver()
                .disconnect(ConnectionLease {
                    conn_id,
                    generation: ConnectionGeneration(1),
                })
                .await;
            return Err(ApiError::from(err));
        }
    };

    let last_connected_at = meta.touch_last_connected(&saved.id).ok();

    let safe_cfg = DriverConnectionConfig {
        conn_id: saved.id.clone(),
        credential_ref,
        tls,
        ssh,
        proxy,
        ..connect_cfg.sanitized()
    };

    registry.register_with_metadata(
        safe_cfg,
        request.environment,
        Some(saved.name),
        ConnectionOrgMetadata {
            group_name,
            favorite: request.favorite,
            sort_order,
            last_connected_at,
        },
        ConnectionState::Ready,
        None,
        Some(driver),
    )?;

    registry.get_summary(&saved.id)
}

#[tauri::command]
pub async fn connection_create(
    registry: State<'_, Arc<ConnectionRegistry>>,
    meta: State<'_, Arc<MetaStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: CreateConnectionRequest,
) -> Result<ConnectionSummary, ApiError> {
    create_connection_with_stores(&registry, &meta, credentials.as_ref(), request).await
}

/// Updates an existing connection's configuration & credentials safely:
/// 1. Preserves existing OS Keyring secrets if no replacement values are supplied.
/// 2. Connects & validates the new driver BEFORE mutating `rivet_meta.db` or Keyring.
/// 3. Bumps `conn_generation` to revoke active tasks, capabilities, and stale DDL plans.
pub async fn update_connection_with_stores(
    registry: &ConnectionRegistry,
    meta: &MetaStore,
    credentials: &dyn CredentialStore,
    request: UpdateConnectionRequest,
) -> Result<ConnectionSummary, ApiError> {
    let name = request.name.trim().to_string();
    if name.is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "connection name must not be empty",
        ));
    }
    let database = normalize_connection_database(request.engine, &request.database)?;
    if matches!(request.engine, EngineKind::Postgres | EngineKind::Mysql)
        && request.host.as_deref().is_none_or(|h| h.trim().is_empty())
    {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "host is required for PostgreSQL/MySQL connections",
        ));
    }

    registry.validate_registered_generation(&request.conn_id, request.generation)?;

    let existing_meta = meta.get_connection(&request.conn_id).ok();
    let existing_secrets = existing_meta
        .as_ref()
        .map(|m| load_secrets_for_record(credentials, m))
        .unwrap_or_default();

    let default_schema = normalize_opt_str(request.default_schema);
    if let Some(ref s) = default_schema {
        validate_schema_identifier(s)?;
    }

    let mut tls = match request.tls {
        Some(t) => resolve_tls(Some(t), request.use_tls),
        None => existing_meta
            .as_ref()
            .map(|m| {
                resolve_tls(
                    Some(TlsConfig::from_json_compat(&m.tls_config_json)),
                    request.use_tls,
                )
            })
            .unwrap_or_else(|| TlsConfig::from_legacy_flag(request.use_tls)),
    };
    let mut ssh = request
        .ssh
        .or_else(|| {
            existing_meta
                .as_ref()
                .map(|m| SshConfig::from_json_compat(&m.ssh_config_json))
        })
        .unwrap_or_default();
    let mut proxy = request
        .proxy
        .or_else(|| {
            existing_meta
                .as_ref()
                .map(|m| ProxyConfig::from_json_compat(&m.proxy_config_json))
        })
        .unwrap_or_default();

    // Preserve existing Keyring refs if omitted by caller
    if tls.client_key_ref.is_none() {
        tls.client_key_ref = existing_meta
            .as_ref()
            .and_then(|m| TlsConfig::from_json_compat(&m.tls_config_json).client_key_ref);
    }
    if let Some(ref em) = existing_meta {
        let old_ssh = SshConfig::from_json_compat(&em.ssh_config_json);
        if ssh.key_ref.is_none() {
            ssh.key_ref = old_ssh.key_ref;
        }
        if ssh.pass_ref.is_none() {
            ssh.pass_ref = old_ssh.pass_ref;
        }
        if ssh.secret_ref.is_none() {
            ssh.secret_ref = old_ssh.secret_ref;
        }
        if proxy.auth_ref.is_none() {
            proxy.auth_ref = ProxyConfig::from_json_compat(&em.proxy_config_json).auth_ref;
        }
    }

    tls.validate()?;
    ssh.validate()?;
    proxy.validate()?;

    let effective_read_only = if request.environment == Environment::Prod {
        true
    } else {
        request.read_only
    };

    let new_db_pwd = request
        .password
        .filter(|p| !p.is_empty())
        .map(SecretBytes::from_utf8);
    let new_tls_key = if let Some(pem) = request.tls_client_key_pem.filter(|s| !s.is_empty()) {
        Some(SecretBytes::from_utf8(pem))
    } else if request.import_tls_key_from_path {
        tls.client_key_path
            .as_deref()
            .map(|p| read_secret_file(p, "TLS client key"))
            .transpose()?
    } else {
        None
    };
    let new_ssh_pwd = request
        .ssh_password
        .filter(|s| !s.is_empty())
        .map(SecretBytes::from_utf8);
    let new_ssh_key = if let Some(pem) = request.ssh_private_key_pem.filter(|s| !s.is_empty()) {
        Some(SecretBytes::from_utf8(pem))
    } else if request.import_ssh_key_from_path {
        ssh.key_file_path
            .as_deref()
            .map(|p| read_secret_file(p, "SSH private key"))
            .transpose()?
    } else {
        None
    };
    let new_ssh_passphrase = request
        .ssh_passphrase
        .filter(|s| !s.is_empty())
        .map(SecretBytes::from_utf8);
    let new_proxy_pwd = request
        .proxy_password
        .filter(|s| !s.is_empty())
        .map(SecretBytes::from_utf8);

    let writing_any_secret = new_db_pwd.is_some()
        || new_tls_key.is_some()
        || new_ssh_pwd.is_some()
        || new_ssh_key.is_some()
        || new_ssh_passphrase.is_some()
        || new_proxy_pwd.is_some();
    if writing_any_secret {
        credentials.health_check().map_err(ApiError::from)?;
    }

    if request.import_tls_key_from_path && new_tls_key.is_some() {
        tls.client_key_path = None;
    }
    if request.import_ssh_key_from_path && new_ssh_key.is_some() {
        ssh.key_file_path = None;
        ssh.auth_method = crate::api::connection::SshAuthMethod::KeyringPem;
    }

    let connect_cfg = DriverConnectionConfig {
        conn_id: request.conn_id.clone(),
        engine: request.engine,
        host: normalize_opt_str(request.host),
        port: request.port,
        database: database.clone(),
        default_schema: default_schema.clone(),
        username: normalize_opt_str(request.username),
        credential_ref: existing_meta
            .as_ref()
            .and_then(|m| m.credential_ref.clone()),
        ephemeral_uri: None,
        read_only: effective_read_only,
        tls: tls.clone(),
        ssh: ssh.clone(),
        proxy: proxy.clone(),
        resolved_secrets: ResolvedDriverSecrets {
            db_password: new_db_pwd.clone().or(existing_secrets.db_password),
            tls_client_key_pem: new_tls_key.clone().or(existing_secrets.tls_client_key_pem),
            ssh_password: new_ssh_pwd.clone().or(existing_secrets.ssh_password),
            ssh_private_key_pem: new_ssh_key.clone().or(existing_secrets.ssh_private_key_pem),
            ssh_passphrase: new_ssh_passphrase
                .clone()
                .or(existing_secrets.ssh_passphrase),
            proxy_password: new_proxy_pwd.clone().or(existing_secrets.proxy_password),
        },
    };

    // Validate connectivity FIRST before mutating metadata or Keyring
    let new_driver = connect_driver(connect_cfg.clone()).await?;

    let mut credential_ref = existing_meta
        .as_ref()
        .and_then(|m| m.credential_ref.clone());
    if let Some(sec) = new_db_pwd {
        let r = put_keyring_secret(
            credentials,
            CredentialKind::DatabasePassword,
            &format!("conn-{}", request.conn_id),
            sec,
        )?;
        credential_ref = Some(r.0);
    }
    if let Some(sec) = new_tls_key {
        let r = put_keyring_secret(
            credentials,
            CredentialKind::TlsClientKey,
            &format!("tls-{}", request.conn_id),
            sec,
        )?;
        tls.client_key_ref = Some(r.0);
    }
    if let Some(sec) = new_ssh_pwd {
        let r = put_keyring_secret(
            credentials,
            CredentialKind::SshPassword,
            &format!("ssh-pwd-{}", request.conn_id),
            sec,
        )?;
        ssh.secret_ref = Some(r.0);
    }
    if let Some(sec) = new_ssh_key {
        let r = put_keyring_secret(
            credentials,
            CredentialKind::SshPrivateKey,
            &format!("ssh-key-{}", request.conn_id),
            sec,
        )?;
        ssh.key_ref = Some(r.0);
    }
    if let Some(sec) = new_ssh_passphrase {
        let r = put_keyring_secret(
            credentials,
            CredentialKind::SshPassphrase,
            &format!("ssh-pass-{}", request.conn_id),
            sec,
        )?;
        ssh.pass_ref = Some(r.0);
    }
    if let Some(sec) = new_proxy_pwd {
        let r = put_keyring_secret(
            credentials,
            CredentialKind::ProxyPassword,
            &format!("proxy-{}", request.conn_id),
            sec,
        )?;
        proxy.auth_ref = Some(r.0);
    }

    let group_name = request
        .group_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| existing_meta.as_ref().and_then(|m| m.group_name.clone()));
    let favorite = request
        .favorite
        .unwrap_or_else(|| existing_meta.as_ref().is_some_and(|m| m.favorite));
    let sort_order = request
        .sort_order
        .unwrap_or_else(|| existing_meta.as_ref().map(|m| m.sort_order).unwrap_or(0));

    let saved = match meta.update_connection(
        &request.conn_id,
        NewConnectionRecord {
            name,
            engine: request.engine,
            environment: request.environment,
            group_name: group_name.clone(),
            default_schema,
            favorite,
            sort_order,
            host: connect_cfg.host.clone(),
            port: connect_cfg.port,
            database_name: database,
            username: connect_cfg.username.clone(),
            credential_ref: credential_ref.clone(),
            tls_config_json: tls.to_meta_json()?,
            ssh_config_json: ssh.to_meta_json()?,
            proxy_config_json: proxy.to_meta_json()?,
            readonly_default: effective_read_only,
        },
    ) {
        Ok(rec) => rec,
        Err(err) => {
            let _ = new_driver
                .as_driver()
                .disconnect(ConnectionLease {
                    conn_id: request.conn_id,
                    generation: ConnectionGeneration(1),
                })
                .await;
            return Err(ApiError::from(err));
        }
    };

    let last_connected_at = meta.touch_last_connected(&saved.id).ok();
    let safe_cfg = DriverConnectionConfig {
        credential_ref,
        tls,
        ssh,
        proxy,
        ..connect_cfg.sanitized()
    };

    let (old_driver, old_lease, _new_lease) = registry.replace_connection_with_org(
        &saved.id,
        Some(request.generation),
        Some(saved.name),
        safe_cfg,
        request.environment,
        Some(ConnectionOrgMetadata {
            group_name,
            favorite,
            sort_order,
            last_connected_at,
        }),
        new_driver,
    )?;
    if let Some(prev) = old_driver {
        let _ = prev.as_driver().disconnect(old_lease).await;
    }

    registry.get_summary(&saved.id)
}

#[tauri::command]
pub async fn connection_update(
    registry: State<'_, Arc<ConnectionRegistry>>,
    meta: State<'_, Arc<MetaStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: UpdateConnectionRequest,
) -> Result<ConnectionSummary, ApiError> {
    update_connection_with_stores(&registry, &meta, credentials.as_ref(), request).await
}

/// Reconnects / recovers a connection from `Ready`, `Degraded`, or `Closed` state.
/// Always bumps `conn_generation` on success, revoking stale tasks and PROD WriteCapabilities.
pub async fn reconnect_connection_with_stores(
    registry: &ConnectionRegistry,
    meta: &MetaStore,
    credentials: &dyn CredentialStore,
    conn_id: &str,
) -> Result<ConnectionSummary, ApiError> {
    let rec = meta.get_connection(conn_id).map_err(ApiError::from)?;
    let tls = TlsConfig::from_json_compat(&rec.tls_config_json);
    let ssh = SshConfig::from_json_compat(&rec.ssh_config_json);
    let proxy = ProxyConfig::from_json_compat(&rec.proxy_config_json);
    let secrets = load_secrets_for_record(credentials, &rec);
    let effective_ro = rec.readonly_default || rec.environment == Environment::Prod;

    let cfg = DriverConnectionConfig {
        conn_id: rec.id.clone(),
        engine: rec.engine,
        host: rec.host.clone(),
        port: rec.port,
        database: rec.database_name.clone(),
        default_schema: rec.default_schema.clone(),
        username: rec.username.clone(),
        credential_ref: rec.credential_ref.clone(),
        ephemeral_uri: None,
        read_only: effective_ro,
        tls: tls.clone(),
        ssh: ssh.clone(),
        proxy: proxy.clone(),
        resolved_secrets: secrets,
    };

    registry.set_connection_state(&rec.id, ConnectionState::Connecting, None);
    let new_driver = match connect_driver(cfg.clone()).await {
        Ok(d) => d,
        Err(err) => {
            let stage = match err.code {
                ErrorCode::SshTunnelFailed => "ssh_tunnel",
                ErrorCode::ProxyFailed => "proxy",
                ErrorCode::TlsConfigInvalid => "tls",
                _ => "reconnect",
            };
            let diag = classify_connection_error(stage, &err.message, rec.engine);
            registry.set_connection_state(&rec.id, ConnectionState::Degraded, Some(diag.clone()));
            return Err(ApiError::new(diag.code, diag.detail.clone())
                .with_details(serde_json::to_value(&diag).unwrap_or(serde_json::Value::Null)));
        }
    };

    let last_connected_at = meta.touch_last_connected(&rec.id).ok();
    let org = ConnectionOrgMetadata {
        group_name: rec.group_name.clone(),
        favorite: rec.favorite,
        sort_order: rec.sort_order,
        last_connected_at: last_connected_at.clone(),
    };
    let safe_cfg = cfg.sanitized();

    if registry.get_summary(&rec.id).is_ok() {
        let (old_driver, old_lease, _new_lease) = registry.replace_connection_with_org(
            &rec.id,
            None,
            Some(rec.name),
            safe_cfg,
            rec.environment,
            Some(org),
            new_driver,
        )?;
        if let Some(prev) = old_driver {
            let _ = prev.as_driver().disconnect(old_lease).await;
        }
    } else {
        registry.register_with_metadata(
            safe_cfg,
            rec.environment,
            Some(rec.name),
            org,
            ConnectionState::Ready,
            None,
            Some(new_driver),
        )?;
    }
    registry.get_summary(&rec.id)
}

#[tauri::command]
pub async fn connection_reconnect(
    registry: State<'_, Arc<ConnectionRegistry>>,
    meta: State<'_, Arc<MetaStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: ReconnectConnectionRequest,
) -> Result<ConnectionSummary, ApiError> {
    reconnect_connection_with_stores(&registry, &meta, credentials.as_ref(), &request.conn_id).await
}

/// Duplicates a saved connection configuration including isolated cloned OS Keyring entries.
pub async fn duplicate_connection_with_stores(
    registry: &ConnectionRegistry,
    meta: &MetaStore,
    credentials: &dyn CredentialStore,
    request: DuplicateConnectionRequest,
) -> Result<ConnectionSummary, ApiError> {
    let source = meta
        .get_connection(&request.conn_id)
        .map_err(ApiError::from)?;
    let tls = TlsConfig::from_json_compat(&source.tls_config_json);
    let ssh = SshConfig::from_json_compat(&source.ssh_config_json);
    let proxy = ProxyConfig::from_json_compat(&source.proxy_config_json);
    let copy_name = request
        .name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{} (副本)", source.name));

    create_connection_with_stores(
        registry,
        meta,
        credentials,
        CreateConnectionRequest {
            name: copy_name,
            engine: source.engine,
            environment: source.environment,
            group_name: source.group_name,
            favorite: source.favorite,
            sort_order: Some(source.sort_order + 1),
            host: source.host,
            port: source.port,
            database: source.database_name,
            default_schema: source.default_schema,
            username: source.username,
            password: None,
            read_only: source.readonly_default,
            use_tls: tls.enabled,
            tls: Some(TlsConfig {
                client_key_ref: None,
                ..tls
            }),
            ssh: Some(SshConfig {
                key_ref: None,
                pass_ref: None,
                secret_ref: None,
                ..ssh
            }),
            proxy: Some(ProxyConfig {
                auth_ref: None,
                ..proxy
            }),
            tls_client_key_pem: None,
            import_tls_key_from_path: false,
            ssh_password: None,
            ssh_private_key_pem: None,
            ssh_passphrase: None,
            import_ssh_key_from_path: false,
            proxy_password: None,
            source_conn_id: Some(source.id),
        },
    )
    .await
}

#[tauri::command]
pub async fn connection_duplicate(
    registry: State<'_, Arc<ConnectionRegistry>>,
    meta: State<'_, Arc<MetaStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: DuplicateConnectionRequest,
) -> Result<ConnectionSummary, ApiError> {
    duplicate_connection_with_stores(&registry, &meta, credentials.as_ref(), request).await
}

pub fn update_connection_meta_with_stores(
    registry: &ConnectionRegistry,
    meta: &MetaStore,
    request: UpdateConnectionMetaRequest,
) -> Result<ConnectionSummary, ApiError> {
    let group_name = normalize_opt_str(request.group_name);
    let rec = meta
        .update_connection_metadata(
            &request.conn_id,
            group_name.clone(),
            request.favorite,
            request.sort_order,
        )
        .map_err(ApiError::from)?;
    registry.update_org_metadata(&rec.id, group_name, rec.favorite, Some(rec.sort_order))
}

#[tauri::command]
pub fn connection_update_meta(
    registry: State<'_, Arc<ConnectionRegistry>>,
    meta: State<'_, Arc<MetaStore>>,
    request: UpdateConnectionMetaRequest,
) -> Result<ConnectionSummary, ApiError> {
    update_connection_meta_with_stores(&registry, &meta, request)
}

pub fn reorder_connections_with_stores(
    registry: &ConnectionRegistry,
    meta: &MetaStore,
    ordered_ids: &[String],
) -> Result<Vec<ConnectionSummary>, ApiError> {
    meta.reorder_connections(ordered_ids)
        .map_err(ApiError::from)?;
    registry.apply_sort_orders(ordered_ids);
    Ok(registry.list_connections())
}

#[tauri::command]
pub fn connection_reorder(
    registry: State<'_, Arc<ConnectionRegistry>>,
    meta: State<'_, Arc<MetaStore>>,
    request: ReorderConnectionsRequest,
) -> Result<Vec<ConnectionSummary>, ApiError> {
    reorder_connections_with_stores(&registry, &meta, &request.ordered_ids)
}

/// Permanently deletes a user-created connection from the active registry, ALL OS Keyring entries,
/// and `rivet_meta.db` (built-in `sqlite-default` is protected from accidental deletion).
pub async fn delete_connection_with_stores(
    registry: &ConnectionRegistry,
    meta: &MetaStore,
    credentials: &dyn CredentialStore,
    conn_id: &str,
) -> Result<(), ApiError> {
    if conn_id == "sqlite-default" {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "built-in sample database 'sqlite-default' cannot be deleted",
        ));
    }

    let existing_meta = meta.get_connection(conn_id).ok();

    if let Ok((Some(driver), old_lease)) = registry.remove(conn_id) {
        let _ = driver.as_driver().disconnect(old_lease).await;
    }

    if let Some(ref em) = existing_meta {
        let tls = TlsConfig::from_json_compat(&em.tls_config_json);
        let ssh = SshConfig::from_json_compat(&em.ssh_config_json);
        let proxy = ProxyConfig::from_json_compat(&em.proxy_config_json);
        cleanup_all_keyring_refs(
            credentials,
            em.credential_ref.as_deref(),
            &tls,
            &ssh,
            &proxy,
        );
        meta.delete_connection(conn_id).map_err(ApiError::from)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn connection_delete(
    registry: State<'_, Arc<ConnectionRegistry>>,
    meta: State<'_, Arc<MetaStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: DeleteConnectionRequest,
) -> Result<(), ApiError> {
    delete_connection_with_stores(&registry, &meta, credentials.as_ref(), &request.conn_id).await
}

#[tauri::command]
pub async fn connection_ping(
    registry: State<'_, Arc<ConnectionRegistry>>,
    meta: State<'_, Arc<MetaStore>>,
    request: ConnectionLeaseRequest,
) -> Result<PingInfo, ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    let engine = registry
        .get_config(&lease.conn_id)
        .map(|c| c.engine)
        .unwrap_or(EngineKind::Sqlite);
    let driver = registry.driver_for_lease(&lease)?;
    match driver.as_driver().ping(lease.clone()).await {
        Ok(info) => {
            registry.set_connection_state(&lease.conn_id, ConnectionState::Ready, None);
            if let Ok(ts) = meta.touch_last_connected(&lease.conn_id) {
                registry.set_last_connected_at(&lease.conn_id, ts);
            }
            Ok(info)
        }
        Err(err) => {
            let api_err = ApiError::from(err);
            let diag = classify_connection_error("ping", &api_err.message, engine);
            registry.set_connection_state(&lease.conn_id, ConnectionState::Degraded, Some(diag));
            Err(api_err)
        }
    }
}

#[tauri::command]
pub async fn connection_close(
    registry: State<'_, Arc<ConnectionRegistry>>,
    request: ConnectionLeaseRequest,
) -> Result<u64, ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    registry.validate_lease(&lease)?;
    let driver = registry.driver_for_lease(&lease).ok();
    let prev = registry.close(&request.conn_id)?;
    if let Some(drv) = driver {
        let _ = drv.as_driver().disconnect(lease).await;
    }
    Ok(prev.0)
}

pub async fn discover_catalog_with_stores(
    registry: &ConnectionRegistry,
    conn_id: &str,
    generation: u64,
) -> Result<CatalogDiscoveryResponse, ApiError> {
    let lease = ConnectionLease {
        conn_id: conn_id.to_string(),
        generation: ConnectionGeneration(generation),
    };
    let driver = registry.driver_for_lease(&lease)?;
    driver
        .discover_catalog(&lease)
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn connection_discover_catalog(
    registry: State<'_, Arc<ConnectionRegistry>>,
    request: ConnectionLeaseRequest,
) -> Result<CatalogDiscoveryResponse, ApiError> {
    discover_catalog_with_stores(&registry, &request.conn_id, request.generation).await
}

#[tauri::command]
pub async fn schema_snapshot(
    registry: State<'_, Arc<ConnectionRegistry>>,
    request: ConnectionLeaseRequest,
) -> Result<SchemaSnapshot, ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id,
        generation: ConnectionGeneration(request.generation),
    };
    let driver = registry.driver_for_lease(&lease)?;
    driver
        .as_driver()
        .schema_snapshot(lease)
        .await
        .map_err(ApiError::from)
}

fn validate_relational_or_redis_lease(
    registry: &ConnectionRegistry,
    redis_reg: Option<&RedisWorkbenchRegistry>,
    lease: &ConnectionLease,
) -> Result<bool, ApiError> {
    match registry.validate_lease(lease) {
        Ok(()) => Ok(false),
        Err(rel_err) if rel_err.code == ErrorCode::ConnectionClosed => {
            if let Some(rr) = redis_reg {
                rr.validate_lease(&lease.conn_id, lease.generation.0)?;
                Ok(true)
            } else {
                Err(rel_err)
            }
        }
        Err(other) => Err(other),
    }
}

/// Core testable PROD unlock flow enforcing Keyring availability, `ConnectionRegistry` or
/// `RedisWorkbenchRegistry` generation, ticket/reason/reauth validation, and monotonic `Instant`
/// capability issuance (default 15m TTL).
pub fn unlock_prod_with_stores(
    window_label: &str,
    registry: &ConnectionRegistry,
    credentials: &dyn CredentialStore,
    capabilities: &dyn CapabilityStore,
    request: UnlockProdRequest,
) -> Result<WriteCapabilityResponse, ApiError> {
    unlock_prod_with_stores_and_redis(
        window_label,
        registry,
        None,
        credentials,
        capabilities,
        request,
    )
}

pub fn unlock_prod_with_stores_and_redis(
    window_label: &str,
    registry: &ConnectionRegistry,
    redis_reg: Option<&RedisWorkbenchRegistry>,
    credentials: &dyn CredentialStore,
    capabilities: &dyn CapabilityStore,
    request: UnlockProdRequest,
) -> Result<WriteCapabilityResponse, ApiError> {
    // 1. Keyring MUST be available; fail closed with CREDENTIAL_STORE_UNAVAILABLE (no fallback)
    credentials.health_check().map_err(ApiError::from)?;

    // 2. Validate active connection (relational OR Redis) & exact generation
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    validate_relational_or_redis_lease(registry, redis_reg, &lease)?;

    // 3. Scope defaults to least-privilege grid_write + sql_write when omitted
    let scope = request
        .scopes
        .map(CapabilityScope::from)
        .unwrap_or(CapabilityScope {
            grid_write: true,
            sql_write: true,
            ddl: false,
            import: false,
            export_unmasked: false,
        });

    let ttl = Duration::from_secs(
        request
            .ttl_seconds
            .unwrap_or_else(|| MAX_CAPABILITY_TTL.as_secs()),
    );

    let cap = capabilities
        .issue(UnlockRequest {
            conn_id: request.conn_id,
            generation: lease.generation,
            owner_id: request.owner_id,
            window_label: window_label.to_string(),
            scope,
            ttl,
            reason: request.reason,
            ticket: request.ticket,
            reauth_token: ReauthToken::new(request.reauth_token),
        })
        .map_err(ApiError::from)?;

    Ok(WriteCapabilityResponse {
        token: cap.token_id,
        conn_id: cap.conn_id,
        generation: cap.generation.0,
        scopes: cap.scope.into(),
        expires_in_seconds: ttl.as_secs(),
        audit_id: cap.audit_id,
    })
}

/// Full PROD unlock flow that ALSO persists an AEAD-sealed `AuditAction::Unlock` record
/// to `AuditSink` (`SqliteAuditStore`), revoking the capability fail-closed if audit fails.
pub fn unlock_prod_with_audit(
    window_label: &str,
    registry: &ConnectionRegistry,
    credentials: &dyn CredentialStore,
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    request: UnlockProdRequest,
) -> Result<WriteCapabilityResponse, ApiError> {
    unlock_prod_with_audit_and_redis(
        window_label,
        registry,
        None,
        credentials,
        capabilities,
        audit_sink,
        request,
    )
}

pub fn unlock_prod_with_audit_and_redis(
    window_label: &str,
    registry: &ConnectionRegistry,
    redis_reg: Option<&RedisWorkbenchRegistry>,
    credentials: &dyn CredentialStore,
    capabilities: &dyn CapabilityStore,
    audit_sink: &dyn AuditSink,
    request: UnlockProdRequest,
) -> Result<WriteCapabilityResponse, ApiError> {
    let ticket_clean = redact_log_message(&request.ticket);
    let reason_clean = redact_log_message(&request.reason);
    let owner_id = request.owner_id.clone();

    let resp = unlock_prod_with_stores_and_redis(
        window_label,
        registry,
        redis_reg,
        credentials,
        capabilities,
        request,
    )?;

    let detail_bytes = serde_json::to_vec(&serde_json::json!({
        "connId": resp.conn_id,
        "ticket": ticket_clean,
        "reason": reason_clean,
        "scopes": resp.scopes,
        "expiresInSeconds": resp.expires_in_seconds,
    }))
    .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;

    let seal_and_append = (|| -> Result<(), ApiError> {
        let sealed = audit_sink
            .seal_payload(&detail_bytes)
            .map_err(ApiError::from)?;
        audit_sink
            .append(AuditRecordInput {
                audit_id: resp.audit_id.clone(),
                conn_id: resp.conn_id.clone(),
                generation: resp.generation,
                owner_id_hash: hash_audit_field(&owner_id),
                action: AuditAction::Unlock,
                request_hash: hash_audit_field(&format!(
                    "unlock:{}:{}:{}",
                    resp.conn_id, resp.generation, ticket_clean
                )),
                target: Some(QualifiedName {
                    schema: None,
                    name: resp.conn_id.clone(),
                }),
                before: None,
                after: Some(sealed),
                metadata: serde_json::json!({
                    "connId": resp.conn_id,
                    "ticket": ticket_clean,
                    "expiresInSeconds": resp.expires_in_seconds,
                    "scopes": resp.scopes,
                }),
                status: AuditStatus::Committed,
            })
            .map_err(ApiError::from)?;
        audit_sink.flush().map_err(ApiError::from)?;
        Ok(())
    })();

    if let Err(err) = seal_and_append {
        // Fail closed: if audit persistence fails, immediately revoke the issued capability!
        capabilities.revoke(&resp.conn_id, ConnectionGeneration(resp.generation));
        return Err(err);
    }

    Ok(resp)
}

#[tauri::command]
pub async fn conn_unlock_prod(
    window: WebviewWindow,
    registry: State<'_, Arc<ConnectionRegistry>>,
    redis_reg: State<'_, Arc<RedisWorkbenchRegistry>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    request: UnlockProdRequest,
) -> Result<WriteCapabilityResponse, ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    validate_relational_or_redis_lease(&registry, Some(redis_reg.as_ref()), &lease)?;
    let prompt = format!(
        "Rivet：确认临时解锁连接 {}，工单 {}",
        request.conn_id, request.ticket
    );
    let mut request = request;
    crate::security::reauth::verify(&window, prompt).await?;
    request.reauth_token = Uuid::new_v4().to_string();
    // Recheck lease and Keyring after the OS dialog, before issuing a scoped grant.
    unlock_prod_with_audit_and_redis(
        window.label(),
        registry.as_ref(),
        Some(redis_reg.as_ref()),
        credentials.as_ref(),
        capabilities.as_ref(),
        audit_store.as_ref(),
        request,
    )
}

/// Immediately revokes all active backend `WriteCapability` grants for `(conn_id, generation)`
/// across both relational connections and Redis workbench sessions (R2-16, R5-06).
#[tauri::command]
pub fn conn_relock_prod(
    registry: State<'_, Arc<ConnectionRegistry>>,
    redis_reg: State<'_, Arc<RedisWorkbenchRegistry>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    request: ConnectionLeaseRequest,
) -> Result<(), ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    validate_relational_or_redis_lease(registry.as_ref(), Some(redis_reg.as_ref()), &lease)?;
    capabilities.revoke(&request.conn_id, lease.generation);
    Ok(())
}

#[cfg(test)]
mod database_normalization_tests {
    use super::*;

    #[test]
    fn mysql_allows_empty_database_for_server_level_connections() {
        assert_eq!(
            normalize_connection_database(EngineKind::Mysql, "").unwrap(),
            ""
        );
        assert_eq!(
            normalize_connection_database(EngineKind::Mysql, "   ").unwrap(),
            ""
        );
        assert_eq!(
            normalize_connection_database(EngineKind::Mysql, " rivet_test ").unwrap(),
            "rivet_test"
        );
    }

    #[test]
    fn postgres_defaults_empty_database_to_postgres() {
        assert_eq!(
            normalize_connection_database(EngineKind::Postgres, "").unwrap(),
            "postgres"
        );
        assert_eq!(
            normalize_connection_database(EngineKind::Postgres, "   ").unwrap(),
            "postgres"
        );
        assert_eq!(
            normalize_connection_database(EngineKind::Postgres, " orders ").unwrap(),
            "orders"
        );
    }

    #[test]
    fn sqlite_still_requires_non_empty_file_path() {
        let err = normalize_connection_database(EngineKind::Sqlite, "  ").unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidRequest);
        assert_eq!(
            normalize_connection_database(EngineKind::Sqlite, " /tmp/app.db ").unwrap(),
            "/tmp/app.db"
        );
    }
}
