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

    let conn_id = Uuid::new_v4().to_string();
    let mut ephemeral_uri: Option<String> = None;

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
        // R2-15: Propagate `use_tls` explicitly to PostgreSQL / MySQL driver URI parameters
        let tls_query = if request.use_tls {
            match request.engine {
                EngineKind::Postgres => "?sslmode=require",
                EngineKind::Mysql => "?ssl-mode=REQUIRED",
                EngineKind::Sqlite => "",
            }
        } else {
            ""
        };
        ephemeral_uri = Some(format!(
            "{scheme}://{auth}{host}:{port}/{}{tls_query}",
            request.database
        ));
    }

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

    Ok(ConnectionSummary {
        conn_id: lease.conn_id,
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
