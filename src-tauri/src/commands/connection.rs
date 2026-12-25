use crate::api::connection::{parse_connection_uri, ParseUriRequest, ParsedConnection};
use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::drivers::lease::{ConnectionRegistry, ConnectionSummary};
use crate::drivers::mysql::MysqlDriver;
use crate::drivers::postgres::PostgresDriver;
use crate::drivers::sqlite::SqliteDriver;
use crate::drivers::{
    ConnectionGeneration, ConnectionLease, DriverConnectionConfig, EngineDriver, EngineKind,
    PingInfo, RivetDriver, SchemaSnapshot,
};
use crate::security::capability::{
    CapabilityScope, CapabilityStore, ReauthToken, UnlockProdRequest, UnlockRequest,
    WriteCapabilityResponse, MAX_CAPABILITY_TTL,
};
use crate::security::keyring::{CredentialKind, CredentialRef, CredentialStore, SecretBytes};
use crate::storage::meta::{Environment, MetaStore, NewConnectionRecord};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;
use tauri::{State, WebviewWindow};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateConnectionRequest {
    pub name: String,
    pub engine: EngineKind,
    pub environment: Environment,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    pub database: String,
    #[serde(default)]
    pub username: Option<String>,
    /// Secret password sent transiently over IPC; stored ONLY in OS Keyring, never in `rivet_meta.db`.
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub use_tls: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionLeaseRequest {
    pub conn_id: String,
    pub generation: u64,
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
pub async fn connection_create(
    registry: State<'_, Arc<ConnectionRegistry>>,
    meta: State<'_, Arc<MetaStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: CreateConnectionRequest,
) -> Result<ConnectionSummary, ApiError> {
    if request.name.trim().is_empty() || request.database.trim().is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "connection name and database must not be empty",
        ));
    }

    // Security invariant: PROD connections ALWAYS force read_only = true regardless of UI toggle
    let effective_read_only = if request.environment == Environment::Prod {
        true
    } else {
        request.read_only
    };

    let mut credential_ref: Option<String> = None;
    let mut ephemeral_uri: Option<String> = None;

    if let Some(ref pwd) = request.password {
        if !pwd.is_empty() {
            credentials.health_check().map_err(ApiError::from)?;
            let cref = CredentialRef::new(
                CredentialKind::DatabasePassword,
                format!("conn-{}", Uuid::new_v4()),
            )
            .map_err(ApiError::from)?;
            credentials
                .put(
                    CredentialKind::DatabasePassword,
                    &cref,
                    SecretBytes::from_utf8(pwd.clone()),
                )
                .map_err(ApiError::from)?;
            credential_ref = Some(cref.0);
        }
    }

    if matches!(request.engine, EngineKind::Postgres | EngineKind::Mysql) {
        let host = request
            .host
            .as_deref()
            .filter(|h| !h.trim().is_empty())
            .ok_or_else(|| {
                ApiError::new(
                    ErrorCode::InvalidRequest,
                    "host is required for PostgreSQL/MySQL connections",
                )
            })?;
        let port = request.port.unwrap_or(match request.engine {
            EngineKind::Postgres => 5432,
            EngineKind::Mysql => 3306,
            EngineKind::Sqlite => 0,
        });
        let user = request.username.as_deref().unwrap_or("");
        let pwd = request.password.as_deref().unwrap_or("");
        let scheme = match request.engine {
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
        ephemeral_uri = Some(format!(
            "{scheme}://{auth}{host}:{port}/{}",
            request.database
        ));
    }

    let saved = meta
        .insert_connection(NewConnectionRecord {
            name: request.name.trim().to_string(),
            engine: request.engine,
            environment: request.environment,
            group_name: None,
            host: request.host.clone(),
            port: request.port,
            database_name: request.database.clone(),
            username: request.username.clone(),
            credential_ref: credential_ref.clone(),
            tls_config_json: serde_json::json!({ "enabled": request.use_tls }).to_string(),
            ssh_config_json: "{}".into(),
            readonly_default: effective_read_only,
        })
        .map_err(ApiError::from)?;

    let cfg = DriverConnectionConfig {
        conn_id: saved.id.clone(),
        engine: request.engine,
        host: request.host,
        port: request.port,
        database: request.database,
        username: request.username,
        credential_ref,
        ephemeral_uri,
        read_only: effective_read_only,
    };

    let driver: Arc<EngineDriver> = match request.engine {
        EngineKind::Sqlite => {
            let d = SqliteDriver::new();
            d.connect(cfg.clone()).await.map_err(ApiError::from)?;
            Arc::new(EngineDriver::Sqlite(d))
        }
        EngineKind::Postgres => {
            let d = PostgresDriver::new();
            d.connect(cfg.clone()).await.map_err(ApiError::from)?;
            Arc::new(EngineDriver::Postgres(d))
        }
        EngineKind::Mysql => {
            let d = MysqlDriver::new();
            d.connect(cfg.clone()).await.map_err(ApiError::from)?;
            Arc::new(EngineDriver::Mysql(d))
        }
    };

    // Strip ephemeral URI before storing config in registry memory
    let mut safe_cfg = cfg;
    safe_cfg.ephemeral_uri = None;
    let lease = registry.register(safe_cfg.clone(), driver)?;

    Ok(ConnectionSummary {
        conn_id: lease.conn_id,
        engine: safe_cfg.engine,
        host: safe_cfg.host,
        port: safe_cfg.port,
        database: safe_cfg.database,
        username: safe_cfg.username,
        read_only: safe_cfg.read_only,
        generation: lease.generation.0,
        state: crate::drivers::lease::ConnectionState::Ready,
    })
}

#[tauri::command]
pub async fn connection_ping(
    registry: State<'_, Arc<ConnectionRegistry>>,
    request: ConnectionLeaseRequest,
) -> Result<PingInfo, ApiError> {
    let lease = ConnectionLease {
        conn_id: request.conn_id,
        generation: ConnectionGeneration(request.generation),
    };
    let driver = registry.driver_for_lease(&lease)?;
    driver.as_driver().ping(lease).await.map_err(ApiError::from)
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
    let driver = registry.driver_for_lease(&lease)?;
    let prev = registry.close(&request.conn_id)?;
    let _ = driver.as_driver().disconnect(lease).await;
    Ok(prev.0)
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

/// Core testable PROD unlock flow enforcing Keyring availability, `ConnectionRegistry` generation,
/// ticket/reason/reauth validation, and monotonic `Instant` capability issuance (default 15m TTL).
pub fn unlock_prod_with_stores(
    window_label: &str,
    registry: &ConnectionRegistry,
    credentials: &dyn CredentialStore,
    capabilities: &dyn CapabilityStore,
    request: UnlockProdRequest,
) -> Result<WriteCapabilityResponse, ApiError> {
    // 1. Keyring MUST be available; fail closed with CREDENTIAL_STORE_UNAVAILABLE (no fallback)
    credentials.health_check().map_err(ApiError::from)?;

    // 2. Validate active connection & exact generation (stale generation -> STALE_GENERATION)
    let lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    registry.validate_lease(&lease)?;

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

#[tauri::command]
pub fn conn_unlock_prod(
    window: WebviewWindow,
    registry: State<'_, Arc<ConnectionRegistry>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    request: UnlockProdRequest,
) -> Result<WriteCapabilityResponse, ApiError> {
    unlock_prod_with_stores(
        window.label(),
        registry.as_ref(),
        credentials.as_ref(),
        capabilities.as_ref(),
        request,
    )
}
