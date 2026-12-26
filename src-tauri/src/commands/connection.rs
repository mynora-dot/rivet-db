use crate::api::connection::{parse_connection_uri, ParseUriRequest, ParsedConnection};
use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::drivers::lease::{ConnectionRegistry, ConnectionSummary};
use crate::drivers::mysql::MysqlDriver;
use crate::drivers::postgres::PostgresDriver;
use crate::drivers::redis::RedisWorkbenchRegistry;
use crate::drivers::sqlite::SqliteDriver;
use crate::drivers::{
    ConnectionGeneration, ConnectionLease, DriverConnectionConfig, EngineDriver, EngineKind,
    PingInfo, RivetDriver, SchemaSnapshot,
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
pub struct UpdateConnectionRequest {
    pub conn_id: String,
    pub generation: u64,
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
    /// Optional new password; if omitted/empty on remote engine, existing Keyring password is preserved.
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub use_tls: bool,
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

    let conn_id = Uuid::new_v4().to_string();
    let ephemeral_uri = build_remote_ephemeral_uri(
        request.engine,
        request.host.as_deref(),
        request.port,
        &request.database,
        request.username.as_deref(),
        request.password.as_deref(),
        request.use_tls,
    )?;

    // Pre-check OS Keyring availability before connecting when a password must be persisted
    let has_password = request.password.as_deref().is_some_and(|p| !p.is_empty());
    if has_password {
        credentials.health_check().map_err(ApiError::from)?;
    }

    // R2-06: Connect & validate live driver FIRST so failed connection attempts leave ZERO
    // orphan metadata rows in `rivet_meta.db` and ZERO orphan secrets in OS Keyring!
    let connect_cfg = DriverConnectionConfig {
        conn_id: conn_id.clone(),
        engine: request.engine,
        host: request.host.clone(),
        port: request.port,
        database: request.database.clone(),
        username: request.username.clone(),
        credential_ref: None,
        ephemeral_uri,
        read_only: effective_read_only,
    };

    let driver: Arc<EngineDriver> = match request.engine {
        EngineKind::Sqlite => {
            let d = SqliteDriver::new();
            d.connect(connect_cfg.clone())
                .await
                .map_err(ApiError::from)?;
            Arc::new(EngineDriver::Sqlite(d))
        }
        EngineKind::Postgres => {
            let d = PostgresDriver::new();
            d.connect(connect_cfg.clone())
                .await
                .map_err(ApiError::from)?;
            Arc::new(EngineDriver::Postgres(d))
        }
        EngineKind::Mysql => {
            let d = MysqlDriver::new();
            d.connect(connect_cfg.clone())
                .await
                .map_err(ApiError::from)?;
            Arc::new(EngineDriver::Mysql(d))
        }
    };

    // Only AFTER connectivity succeeded: persist password in OS Keyring (if provided)
    let mut credential_ref: Option<String> = None;
    let mut stored_cref: Option<CredentialRef> = None;
    if let Some(ref pwd) = request.password {
        if !pwd.is_empty() {
            let cref =
                CredentialRef::new(CredentialKind::DatabasePassword, format!("conn-{conn_id}"))
                    .map_err(ApiError::from)?;
            if let Err(err) = credentials.put(
                CredentialKind::DatabasePassword,
                &cref,
                SecretBytes::from_utf8(pwd.clone()),
            ) {
                let _ = driver
                    .as_driver()
                    .disconnect(ConnectionLease {
                        conn_id: conn_id.clone(),
                        generation: ConnectionGeneration(1),
                    })
                    .await;
                return Err(ApiError::from(err));
            }
            credential_ref = Some(cref.0.clone());
            stored_cref = Some(cref);
        }
    }

    // Persist metadata with the exact `conn_id` used by the live driver; roll back keyring/driver on error
    let saved = match meta.ensure_connection_with_id(
        &conn_id,
        NewConnectionRecord {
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
        },
    ) {
        Ok(rec) => rec,
        Err(err) => {
            if let Some(ref cref) = stored_cref {
                let _ = credentials.delete(CredentialKind::DatabasePassword, cref);
            }
            let _ = driver
                .as_driver()
                .disconnect(ConnectionLease {
                    conn_id: conn_id.clone(),
                    generation: ConnectionGeneration(1),
                })
                .await;
            return Err(ApiError::from(err));
        }
    };

    // Strip ephemeral URI before storing config in registry memory
    let display_name = saved.name.clone();
    let safe_cfg = DriverConnectionConfig {
        conn_id: saved.id,
        engine: request.engine,
        host: request.host,
        port: request.port,
        database: request.database,
        username: request.username,
        credential_ref,
        ephemeral_uri: None,
        read_only: effective_read_only,
    };
    let lease =
        registry.register_with_environment(safe_cfg.clone(), request.environment, driver)?;
    registry.set_display_name(&lease.conn_id, display_name.clone());

    Ok(ConnectionSummary {
        conn_id: lease.conn_id,
        name: Some(display_name),
        engine: safe_cfg.engine,
        environment: request.environment,
        host: safe_cfg.host,
        port: safe_cfg.port,
        database: safe_cfg.database,
        username: safe_cfg.username,
        read_only: safe_cfg.read_only,
        generation: lease.generation.0,
        state: crate::drivers::lease::ConnectionState::Ready,
    })
}

/// Updates an existing connection's configuration & credentials safely:
/// 1. Preserves existing OS Keyring password if no new password is supplied.
/// 2. Connects & validates the new driver BEFORE mutating `rivet_meta.db` or Keyring.
/// 3. Bumps `conn_generation` to revoke active tasks, capabilities, and stale DDL plans.
#[tauri::command]
pub async fn connection_update(
    registry: State<'_, Arc<ConnectionRegistry>>,
    meta: State<'_, Arc<MetaStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: UpdateConnectionRequest,
) -> Result<ConnectionSummary, ApiError> {
    if request.name.trim().is_empty() || request.database.trim().is_empty() {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "connection name and database must not be empty",
        ));
    }

    let current_lease = ConnectionLease {
        conn_id: request.conn_id.clone(),
        generation: ConnectionGeneration(request.generation),
    };
    registry.validate_lease(&current_lease)?;

    let existing_meta = meta.get_connection(&request.conn_id).ok();
    let effective_read_only = if request.environment == Environment::Prod {
        true
    } else {
        request.read_only
    };

    // Determine effective password: use newly provided password, or load existing Keyring secret
    let provided_password = request
        .password
        .as_deref()
        .filter(|p| !p.is_empty())
        .map(str::to_string);
    let mut effective_password = provided_password.clone();
    if effective_password.is_none()
        && matches!(request.engine, EngineKind::Postgres | EngineKind::Mysql)
    {
        if let Some(ref cref_str) = existing_meta
            .as_ref()
            .and_then(|m| m.credential_ref.clone())
        {
            if let Ok(cref) = CredentialRef::parse(cref_str) {
                if let Ok(secret) = credentials.get(CredentialKind::DatabasePassword, &cref) {
                    if let Ok(s) = std::str::from_utf8(secret.as_bytes()) {
                        if !s.is_empty() {
                            effective_password = Some(s.to_string());
                        }
                    }
                }
            }
        }
    }

    let ephemeral_uri = build_remote_ephemeral_uri(
        request.engine,
        request.host.as_deref(),
        request.port,
        &request.database,
        request.username.as_deref(),
        effective_password.as_deref(),
        request.use_tls,
    )?;

    if provided_password.is_some() {
        credentials.health_check().map_err(ApiError::from)?;
    }

    let connect_cfg = DriverConnectionConfig {
        conn_id: request.conn_id.clone(),
        engine: request.engine,
        host: request.host.clone(),
        port: request.port,
        database: request.database.clone(),
        username: request.username.clone(),
        credential_ref: existing_meta
            .as_ref()
            .and_then(|m| m.credential_ref.clone()),
        ephemeral_uri,
        read_only: effective_read_only,
    };

    // Validate connectivity FIRST before mutating metadata or Keyring
    let new_driver: Arc<EngineDriver> = match request.engine {
        EngineKind::Sqlite => {
            let d = SqliteDriver::new();
            d.connect(connect_cfg.clone())
                .await
                .map_err(ApiError::from)?;
            Arc::new(EngineDriver::Sqlite(d))
        }
        EngineKind::Postgres => {
            let d = PostgresDriver::new();
            d.connect(connect_cfg.clone())
                .await
                .map_err(ApiError::from)?;
            Arc::new(EngineDriver::Postgres(d))
        }
        EngineKind::Mysql => {
            let d = MysqlDriver::new();
            d.connect(connect_cfg.clone())
                .await
                .map_err(ApiError::from)?;
            Arc::new(EngineDriver::Mysql(d))
        }
    };

    let mut credential_ref = existing_meta
        .as_ref()
        .and_then(|m| m.credential_ref.clone());
    if let Some(ref pwd) = provided_password {
        let cref = CredentialRef::new(
            CredentialKind::DatabasePassword,
            format!("conn-{}", request.conn_id),
        )
        .map_err(ApiError::from)?;
        if let Err(err) = credentials.put(
            CredentialKind::DatabasePassword,
            &cref,
            SecretBytes::from_utf8(pwd.clone()),
        ) {
            let _ = new_driver
                .as_driver()
                .disconnect(ConnectionLease {
                    conn_id: request.conn_id.clone(),
                    generation: ConnectionGeneration(1),
                })
                .await;
            return Err(ApiError::from(err));
        }
        credential_ref = Some(cref.0);
    }

    let saved = match meta.update_connection(
        &request.conn_id,
        NewConnectionRecord {
            name: request.name.trim().to_string(),
            engine: request.engine,
            environment: request.environment,
            group_name: existing_meta.as_ref().and_then(|m| m.group_name.clone()),
            host: request.host.clone(),
            port: request.port,
            database_name: request.database.clone(),
            username: request.username.clone(),
            credential_ref: credential_ref.clone(),
            tls_config_json: serde_json::json!({ "enabled": request.use_tls }).to_string(),
            ssh_config_json: existing_meta
                .as_ref()
                .map(|m| m.ssh_config_json.clone())
                .unwrap_or_else(|| "{}".into()),
            readonly_default: effective_read_only,
        },
    ) {
        Ok(rec) => rec,
        Err(err) => {
            let _ = new_driver
                .as_driver()
                .disconnect(ConnectionLease {
                    conn_id: request.conn_id.clone(),
                    generation: ConnectionGeneration(1),
                })
                .await;
            return Err(ApiError::from(err));
        }
    };

    let safe_cfg = DriverConnectionConfig {
        conn_id: saved.id.clone(),
        engine: request.engine,
        host: request.host,
        port: request.port,
        database: request.database,
        username: request.username,
        credential_ref,
        ephemeral_uri: None,
        read_only: effective_read_only,
    };

    let (old_driver, old_lease, new_lease) = registry.replace_connection(
        &saved.id,
        request.generation,
        Some(saved.name.clone()),
        safe_cfg.clone(),
        request.environment,
        new_driver,
    )?;
    let _ = old_driver.as_driver().disconnect(old_lease).await;

    Ok(ConnectionSummary {
        conn_id: new_lease.conn_id,
        name: Some(saved.name),
        engine: safe_cfg.engine,
        environment: request.environment,
        host: safe_cfg.host,
        port: safe_cfg.port,
        database: safe_cfg.database,
        username: safe_cfg.username,
        read_only: safe_cfg.read_only,
        generation: new_lease.generation.0,
        state: crate::drivers::lease::ConnectionState::Ready,
    })
}

/// Permanently deletes a user-created connection from the active registry, OS Keyring,
/// and `rivet_meta.db` (built-in `sqlite-default` is protected from accidental deletion).
#[tauri::command]
pub async fn connection_delete(
    registry: State<'_, Arc<ConnectionRegistry>>,
    meta: State<'_, Arc<MetaStore>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: DeleteConnectionRequest,
) -> Result<(), ApiError> {
    if request.conn_id == "sqlite-default" {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "built-in sample database 'sqlite-default' cannot be deleted",
        ));
    }

    let existing_meta = meta.get_connection(&request.conn_id).ok();

    if let Ok((driver, old_lease)) = registry.remove(&request.conn_id) {
        let _ = driver.as_driver().disconnect(old_lease).await;
    }

    if let Some(ref cref_str) = existing_meta
        .as_ref()
        .and_then(|m| m.credential_ref.clone())
    {
        if let Ok(cref) = CredentialRef::parse(cref_str) {
            let _ = credentials.delete(CredentialKind::DatabasePassword, &cref);
        }
    }

    if existing_meta.is_some() {
        meta.delete_connection(&request.conn_id)
            .map_err(ApiError::from)?;
    }
    Ok(())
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
pub fn conn_unlock_prod(
    window: WebviewWindow,
    registry: State<'_, Arc<ConnectionRegistry>>,
    redis_reg: State<'_, Arc<RedisWorkbenchRegistry>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    audit_store: State<'_, Arc<SqliteAuditStore>>,
    request: UnlockProdRequest,
) -> Result<WriteCapabilityResponse, ApiError> {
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
