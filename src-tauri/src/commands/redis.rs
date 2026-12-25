use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::drivers::redis::{
    classify_redis_command, now_ms_since, run_live_redis_resp2, tokenize_redis_cli,
    RedisCommandClass, RedisExecResponse, RedisKeySummary, RedisScanResponse, RedisSessionEntry,
    RedisSessionSummary, RedisWorkbenchRegistry, Resp2Value, SandboxRedisStore,
    MAX_REDIS_SCAN_COUNT,
};
use crate::drivers::{ConnectionGeneration, ConnectionLease};
use crate::security::audit::redact_log_message;
use crate::security::capability::{CapabilityScope, CapabilityStore};
use crate::security::keyring::{CredentialKind, CredentialRef, CredentialStore, SecretBytes};
use crate::storage::meta::Environment;
use serde::Deserialize;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{State, WebviewWindow};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisConnectRequest {
    pub name: String,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub db: u8,
    pub environment: Environment,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub sandbox: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisScanRequest {
    pub session_id: String,
    #[serde(default = "default_cursor")]
    pub cursor: String,
    #[serde(default = "default_pattern")]
    pub pattern: String,
    #[serde(default = "default_scan_count")]
    pub count: usize,
}

fn default_cursor() -> String {
    "0".to_string()
}
fn default_pattern() -> String {
    "*".to_string()
}
fn default_scan_count() -> usize {
    50
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisExecRequest {
    pub session_id: String,
    pub owner_id: String,
    pub command_line: String,
    #[serde(default)]
    pub write_capability: Option<String>,
}

#[tauri::command]
pub fn redis_session_list(
    redis_reg: State<'_, Arc<RedisWorkbenchRegistry>>,
) -> Result<Vec<RedisSessionSummary>, ApiError> {
    Ok(redis_reg.list())
}

pub async fn connect_redis_with_stores(
    redis_reg: &RedisWorkbenchRegistry,
    credentials: &dyn CredentialStore,
    request: RedisConnectRequest,
) -> Result<RedisSessionSummary, ApiError> {
    let host = request.host.trim().to_string();
    if host.is_empty() && !request.sandbox {
        return Err(ApiError::new(
            ErrorCode::InvalidRequest,
            "Redis host must not be empty",
        ));
    }
    let port = if request.port == 0 {
        6379
    } else {
        request.port
    };
    // PROD connections ALWAYS enforce read_only = true in Rust
    let effective_read_only = request.read_only || request.environment == Environment::Prod;
    let session_id = format!("redis-{}", uuid::Uuid::new_v4());

    let mut credential_ref: Option<String> = None;
    if let Some(ref pwd) = request.password {
        if !pwd.is_empty() {
            let cref = CredentialRef::new(CredentialKind::DatabasePassword, &session_id)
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

    if !request.sandbox {
        let ping_res = run_live_redis_resp2(
            &host,
            port,
            request.db,
            request.password.as_deref(),
            &["PING".into()],
        )
        .await;
        if let Err(err) = ping_res {
            if let Some(ref cref_str) = credential_ref {
                let _ = credentials.delete(
                    CredentialKind::DatabasePassword,
                    &CredentialRef(cref_str.clone()),
                );
            }
            return Err(err);
        }
    }

    let summary = redis_reg.insert(RedisSessionEntry {
        summary: RedisSessionSummary {
            session_id,
            name: if request.name.trim().is_empty() {
                format!("{host}:{port}/{}", request.db)
            } else {
                request.name.trim().to_string()
            },
            environment: request.environment,
            host: if request.sandbox {
                "127.0.0.1".into()
            } else {
                host
            },
            port,
            db: request.db,
            read_only: effective_read_only,
            is_sandbox: request.sandbox,
            generation: 1,
        },
        credential_ref,
        sandbox: if request.sandbox {
            Some(Mutex::new(SandboxRedisStore::default()))
        } else {
            None
        },
    });

    Ok(summary)
}

#[tauri::command]
pub async fn redis_session_connect(
    redis_reg: State<'_, Arc<RedisWorkbenchRegistry>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: RedisConnectRequest,
) -> Result<RedisSessionSummary, ApiError> {
    connect_redis_with_stores(redis_reg.as_ref(), credentials.as_ref(), request).await
}

pub async fn scan_redis_with_stores(
    redis_reg: &RedisWorkbenchRegistry,
    credentials: &dyn CredentialStore,
    request: RedisScanRequest,
) -> Result<RedisScanResponse, ApiError> {
    let entry = redis_reg.get(&request.session_id)?;
    let pattern = if request.pattern.trim().is_empty() {
        "*".to_string()
    } else {
        request.pattern.trim().to_string()
    };
    let count = request.count.clamp(1, MAX_REDIS_SCAN_COUNT);

    if let Some(ref sb) = entry.sandbox {
        let guard = sb.lock().unwrap();
        return guard.scan(&request.cursor, &pattern, count);
    }

    let password = entry.credential_ref.as_ref().and_then(|r| {
        credentials
            .get(CredentialKind::DatabasePassword, &CredentialRef(r.clone()))
            .ok()
            .map(|s| String::from_utf8_lossy(s.as_bytes()).into_owned())
    });

    let scan_resp = run_live_redis_resp2(
        &entry.summary.host,
        entry.summary.port,
        entry.summary.db,
        password.as_deref(),
        &[
            "SCAN".into(),
            request.cursor.clone(),
            "MATCH".into(),
            pattern,
            "COUNT".into(),
            count.to_string(),
        ],
    )
    .await?;

    let (next_cursor, keys) = match scan_resp {
        Resp2Value::Array(Some(mut arr)) if arr.len() >= 2 => {
            let next_cur = match arr.remove(0) {
                Resp2Value::BulkString(Some(s)) | Resp2Value::SimpleString(s) => s,
                _ => "0".into(),
            };
            let key_list = match arr.remove(0) {
                Resp2Value::Array(Some(ks)) => ks
                    .into_iter()
                    .filter_map(|v| match v {
                        Resp2Value::BulkString(Some(s)) | Resp2Value::SimpleString(s) => Some(s),
                        _ => None,
                    })
                    .collect::<Vec<_>>(),
                _ => vec![],
            };
            (next_cur, key_list)
        }
        Resp2Value::Error(e) => return Err(ApiError::new(ErrorCode::InvalidRequest, e)),
        _ => ("0".into(), vec![]),
    };

    let mut items = Vec::with_capacity(keys.len());
    for k in keys {
        let key_type = match run_live_redis_resp2(
            &entry.summary.host,
            entry.summary.port,
            entry.summary.db,
            password.as_deref(),
            &["TYPE".into(), k.clone()],
        )
        .await
        {
            Ok(Resp2Value::SimpleString(t)) | Ok(Resp2Value::BulkString(Some(t))) => t,
            _ => "unknown".into(),
        };
        let ttl_seconds = match run_live_redis_resp2(
            &entry.summary.host,
            entry.summary.port,
            entry.summary.db,
            password.as_deref(),
            &["TTL".into(), k.clone()],
        )
        .await
        {
            Ok(Resp2Value::Integer(n)) => n,
            _ => -1,
        };
        items.push(RedisKeySummary {
            key: k,
            key_type,
            ttl_seconds,
        });
    }
    let total_matched_in_page = items.len();
    Ok(RedisScanResponse {
        cursor: request.cursor,
        next_cursor,
        items,
        total_matched_in_page,
    })
}

#[tauri::command]
pub async fn redis_scan(
    redis_reg: State<'_, Arc<RedisWorkbenchRegistry>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    request: RedisScanRequest,
) -> Result<RedisScanResponse, ApiError> {
    scan_redis_with_stores(redis_reg.as_ref(), credentials.as_ref(), request).await
}

/// Executes a guarded Redis command enforcing:
/// - Allowlist classification (rejects unknown commands; never fakes "OK")
/// - Blocks `KEYS` in PROD/STAGING (requires cursor `SCAN`)
/// - Blocks Pub/Sub and blocking commands on shared multiplexed sessions
/// - Blocks dangerous admin commands (`FLUSHALL`, `FLUSHDB`, `CONFIG`, `EVAL`, etc.)
/// - Verifies `WriteCapability` at execution time for read-only/PROD sessions
pub async fn exec_redis_with_stores(
    window_label: &str,
    redis_reg: &RedisWorkbenchRegistry,
    credentials: &dyn CredentialStore,
    capabilities: &dyn CapabilityStore,
    request: RedisExecRequest,
) -> Result<RedisExecResponse, ApiError> {
    let start = Instant::now();
    let entry = redis_reg.get(&request.session_id)?;
    let args = tokenize_redis_cli(&request.command_line)?;
    let cmd_upper = args[0].to_ascii_uppercase();
    let class = classify_redis_command(&cmd_upper, entry.summary.environment);

    match class {
        RedisCommandClass::KeysBlockedInProdStaging => {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                format!(
                    "KEYS is forbidden in {:?} environment; use cursor-based SCAN <cursor> MATCH <pattern> COUNT <n>",
                    entry.summary.environment
                ),
            ));
        }
        RedisCommandClass::DedicatedSessionOnly => {
            return Err(ApiError::new(
                ErrorCode::UnsupportedCapability,
                format!(
                    "command '{cmd_upper}' requires a dedicated Pub/Sub or blocking connection and is forbidden on the shared multiplexed session"
                ),
            ));
        }
        RedisCommandClass::DangerousBlocked => {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                format!("dangerous Redis admin/script command '{cmd_upper}' is blocked by security policy"),
            ));
        }
        RedisCommandClass::UnknownRejected => {
            return Err(ApiError::new(
                ErrorCode::UnsupportedCapability,
                format!("unsupported or unrecognized Redis command '{cmd_upper}' (fail-closed)"),
            ));
        }
        RedisCommandClass::WriteRequiresCapability => {
            if entry.summary.read_only || entry.summary.environment == Environment::Prod {
                let token = request.write_capability.as_deref().unwrap_or("");
                let lease = ConnectionLease {
                    conn_id: entry.summary.session_id.clone(),
                    generation: ConnectionGeneration(entry.summary.generation),
                };
                capabilities
                    .verify_token(
                        token,
                        &lease,
                        &request.owner_id,
                        window_label,
                        CapabilityScope {
                            sql_write: true,
                            ..Default::default()
                        },
                    )
                    .map_err(ApiError::from)?;
            }
        }
        RedisCommandClass::ReadOnlySafe => {}
    }

    let output = if let Some(ref sb) = entry.sandbox {
        let mut guard = sb.lock().unwrap();
        guard.exec(&args)?
    } else {
        let password = entry.credential_ref.as_ref().and_then(|r| {
            credentials
                .get(CredentialKind::DatabasePassword, &CredentialRef(r.clone()))
                .ok()
                .map(|s| String::from_utf8_lossy(s.as_bytes()).into_owned())
        });
        let val = run_live_redis_resp2(
            &entry.summary.host,
            entry.summary.port,
            entry.summary.db,
            password.as_deref(),
            &args,
        )
        .await?;
        val.format_display()
    };

    // Apply redaction on sensitive emails/tokens in PROD output by default
    let safe_output = if entry.summary.environment == Environment::Prod {
        redact_log_message(&output)
    } else {
        output
    };

    Ok(RedisExecResponse {
        command: cmd_upper,
        command_class: class,
        output: safe_output,
        latency_ms: now_ms_since(start),
    })
}

#[tauri::command]
pub async fn redis_exec(
    window: WebviewWindow,
    redis_reg: State<'_, Arc<RedisWorkbenchRegistry>>,
    credentials: State<'_, Arc<dyn CredentialStore>>,
    capabilities: State<'_, Arc<dyn CapabilityStore>>,
    request: RedisExecRequest,
) -> Result<RedisExecResponse, ApiError> {
    exec_redis_with_stores(
        window.label(),
        redis_reg.as_ref(),
        credentials.as_ref(),
        capabilities.as_ref(),
        request,
    )
    .await
}
