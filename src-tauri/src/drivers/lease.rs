use crate::api::connection::{ConnectionDiagnostic, ProxyConfig, SshConfig, TlsConfig};
use crate::api::protocol_v1::{ApiError, ErrorCode};
use crate::drivers::{
    BackendIdentity, ConnectionGeneration, ConnectionLease, DriverConnectionConfig, EngineDriver,
    QueryLease,
};
use crate::storage::meta::Environment;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GenerationReason {
    Reconnect,
    CredentialsChanged,
    ConfigurationChanged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RevokeReason {
    ConnectionClosed,
    WindowDestroyed,
    StaleGeneration,
    CapabilityExpired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionState {
    Connecting,
    Ready,
    Degraded,
    Closed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSummary {
    pub conn_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub engine: crate::drivers::EngineKind,
    pub environment: Environment,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_name: Option<String>,
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub sort_order: i64,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_schema: Option<String>,
    pub username: Option<String>,
    pub read_only: bool,
    #[serde(default)]
    pub use_tls: bool,
    #[serde(default)]
    pub tls: TlsConfig,
    #[serde(default)]
    pub ssh: SshConfig,
    #[serde(default)]
    pub proxy: ProxyConfig,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_connected_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<ConnectionDiagnostic>,
    pub generation: u64,
    pub state: ConnectionState,
}

#[derive(Debug, Clone, Default)]
pub struct ConnectionOrgMetadata {
    pub group_name: Option<String>,
    pub favorite: bool,
    pub sort_order: i64,
    pub last_connected_at: Option<String>,
}

pub struct ConnectionEntry {
    pub name: Option<String>,
    pub config: DriverConnectionConfig,
    pub environment: Environment,
    pub group_name: Option<String>,
    pub favorite: bool,
    pub sort_order: i64,
    pub last_connected_at: Option<String>,
    pub last_error: Option<ConnectionDiagnostic>,
    pub generation: AtomicU64,
    pub state: ConnectionState,
    pub driver: Option<Arc<EngineDriver>>,
}

impl ConnectionEntry {
    fn to_summary(&self) -> ConnectionSummary {
        ConnectionSummary {
            conn_id: self.config.conn_id.clone(),
            name: self.name.clone(),
            engine: self.config.engine,
            environment: self.environment,
            group_name: self.group_name.clone(),
            favorite: self.favorite,
            sort_order: self.sort_order,
            host: self.config.host.clone(),
            port: self.config.port,
            database: self.config.database.clone(),
            default_schema: self.config.default_schema.clone(),
            username: self.config.username.clone(),
            read_only: self.config.read_only,
            use_tls: self.config.tls.enabled,
            tls: self.config.tls.clone(),
            ssh: self.config.ssh.clone(),
            proxy: self.config.proxy.clone(),
            has_password: self.config.credential_ref.is_some(),
            last_connected_at: self.last_connected_at.clone(),
            last_error: self.last_error.clone(),
            generation: self.generation.load(Ordering::SeqCst),
            state: self.state,
        }
    }
}

pub type RevokeHook = Arc<dyn Fn(&str, ConnectionGeneration, RevokeReason) + Send + Sync>;

/// Authoritative in-memory registry managing connection leases and `conn_generation` lifecycles.
/// Initial generation is always 1; reconnect/credential/config changes bump generation and trigger revocation.
#[derive(Default)]
pub struct ConnectionRegistry {
    entries: Mutex<HashMap<String, ConnectionEntry>>,
    revoke_hooks: Mutex<Vec<RevokeHook>>,
}

impl ConnectionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn on_revoke(&self, hook: RevokeHook) {
        self.revoke_hooks.lock().unwrap().push(hook);
    }

    /// Registers a live connection entry starting at `generation = 1`.
    pub fn register(
        &self,
        config: DriverConnectionConfig,
        driver: Arc<EngineDriver>,
    ) -> Result<ConnectionLease, ApiError> {
        let env = if config.read_only {
            Environment::Prod
        } else {
            Environment::Dev
        };
        self.register_with_environment(config, env, driver)
    }

    /// Registers a live connection entry with an explicit persisted `Environment` (`DEV`/`STAGING`/`PROD`).
    pub fn register_with_environment(
        &self,
        config: DriverConnectionConfig,
        environment: Environment,
        driver: Arc<EngineDriver>,
    ) -> Result<ConnectionLease, ApiError> {
        self.register_with_metadata(
            config,
            environment,
            None,
            ConnectionOrgMetadata::default(),
            ConnectionState::Ready,
            None,
            Some(driver),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn register_with_metadata(
        &self,
        config: DriverConnectionConfig,
        environment: Environment,
        name: Option<String>,
        org: ConnectionOrgMetadata,
        state: ConnectionState,
        last_error: Option<ConnectionDiagnostic>,
        driver: Option<Arc<EngineDriver>>,
    ) -> Result<ConnectionLease, ApiError> {
        if config.conn_id.trim().is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "conn_id must not be empty",
            ));
        }
        let safe_config = config.sanitized();
        let conn_id = safe_config.conn_id.clone();
        let entry = ConnectionEntry {
            name,
            config: safe_config,
            environment,
            group_name: org.group_name,
            favorite: org.favorite,
            sort_order: org.sort_order,
            last_connected_at: org.last_connected_at,
            last_error,
            generation: AtomicU64::new(1),
            state,
            driver,
        };
        self.entries.lock().unwrap().insert(conn_id.clone(), entry);
        Ok(ConnectionLease {
            conn_id,
            generation: ConnectionGeneration(1),
        })
    }

    pub fn set_display_name(&self, conn_id: &str, name: String) {
        if let Some(entry) = self.entries.lock().unwrap().get_mut(conn_id) {
            entry.name = Some(name);
        }
    }

    pub fn set_connection_state(
        &self,
        conn_id: &str,
        state: ConnectionState,
        last_error: Option<ConnectionDiagnostic>,
    ) {
        if let Some(entry) = self.entries.lock().unwrap().get_mut(conn_id) {
            entry.state = state;
            entry.last_error = last_error;
        }
    }

    pub fn set_last_connected_at(&self, conn_id: &str, ts: String) {
        if let Some(entry) = self.entries.lock().unwrap().get_mut(conn_id) {
            entry.last_connected_at = Some(ts);
        }
    }

    pub fn update_org_metadata(
        &self,
        conn_id: &str,
        group_name: Option<String>,
        favorite: bool,
        sort_order: Option<i64>,
    ) -> Result<ConnectionSummary, ApiError> {
        let mut map = self.entries.lock().unwrap();
        let entry = map.get_mut(conn_id).ok_or_else(|| {
            ApiError::new(
                ErrorCode::ConnectionClosed,
                format!("connection '{conn_id}' is not registered"),
            )
        })?;
        entry.group_name = group_name;
        entry.favorite = favorite;
        if let Some(order) = sort_order {
            entry.sort_order = order;
        }
        Ok(entry.to_summary())
    }

    pub fn apply_sort_orders(&self, ordered_ids: &[String]) {
        let mut map = self.entries.lock().unwrap();
        for (idx, cid) in ordered_ids.iter().enumerate() {
            if let Some(entry) = map.get_mut(cid) {
                entry.sort_order = idx as i64;
            }
        }
    }

    pub fn get_summary(&self, conn_id: &str) -> Result<ConnectionSummary, ApiError> {
        let map = self.entries.lock().unwrap();
        map.get(conn_id)
            .map(ConnectionEntry::to_summary)
            .ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("connection '{conn_id}' is not registered"),
                )
            })
    }

    pub fn list_connections(&self) -> Vec<ConnectionSummary> {
        let map = self.entries.lock().unwrap();
        let mut out: Vec<ConnectionSummary> =
            map.values().map(ConnectionEntry::to_summary).collect();
        out.sort_by(|a, b| {
            b.favorite
                .cmp(&a.favorite)
                .then_with(|| a.sort_order.cmp(&b.sort_order))
                .then_with(|| {
                    a.name
                        .as_deref()
                        .unwrap_or(&a.conn_id)
                        .cmp(b.name.as_deref().unwrap_or(&b.conn_id))
                })
                .then_with(|| a.conn_id.cmp(&b.conn_id))
        });
        out
    }

    pub fn get_config(&self, conn_id: &str) -> Result<DriverConnectionConfig, ApiError> {
        let map = self.entries.lock().unwrap();
        map.get(conn_id).map(|e| e.config.clone()).ok_or_else(|| {
            ApiError::new(
                ErrorCode::ConnectionClosed,
                format!("connection '{conn_id}' is not registered"),
            )
        })
    }

    pub fn get_environment(&self, conn_id: &str) -> Result<Environment, ApiError> {
        let map = self.entries.lock().unwrap();
        map.get(conn_id).map(|e| e.environment).ok_or_else(|| {
            ApiError::new(
                ErrorCode::ConnectionClosed,
                format!("connection '{conn_id}' is not registered"),
            )
        })
    }

    pub fn current_generation(&self, conn_id: &str) -> Result<ConnectionGeneration, ApiError> {
        let map = self.entries.lock().unwrap();
        let entry = map.get(conn_id).ok_or_else(|| {
            ApiError::new(
                ErrorCode::ConnectionClosed,
                format!("connection '{conn_id}' is not registered"),
            )
        })?;
        if entry.state == ConnectionState::Closed {
            return Err(ApiError::new(
                ErrorCode::ConnectionClosed,
                format!("connection '{conn_id}' is closed"),
            ));
        }
        Ok(ConnectionGeneration(
            entry.generation.load(Ordering::SeqCst),
        ))
    }

    pub fn current_lease(&self, conn_id: &str) -> Result<ConnectionLease, ApiError> {
        let generation = self.current_generation(conn_id)?;
        Ok(ConnectionLease {
            conn_id: conn_id.to_string(),
            generation,
        })
    }

    pub fn validate_lease(&self, lease: &ConnectionLease) -> Result<(), ApiError> {
        let cur = self.current_generation(&lease.conn_id)?;
        if cur != lease.generation {
            return Err(ApiError::new(
                ErrorCode::StaleGeneration,
                format!(
                    "stale connection generation {} (current {}) for '{}'",
                    lease.generation.0, cur.0, lease.conn_id
                ),
            ));
        }
        Ok(())
    }

    /// Validates that `conn_id` is registered and matches `expected_generation`,
    /// regardless of whether the connection is currently `Closed`, `Degraded`, or `Ready`.
    /// Used by configuration updates so users can edit disconnected connections.
    pub fn validate_registered_generation(
        &self,
        conn_id: &str,
        expected_generation: u64,
    ) -> Result<(), ApiError> {
        let map = self.entries.lock().unwrap();
        let entry = map.get(conn_id).ok_or_else(|| {
            ApiError::new(
                ErrorCode::ConnectionClosed,
                format!("connection '{conn_id}' is not registered"),
            )
        })?;
        let cur = entry.generation.load(Ordering::SeqCst);
        if cur != expected_generation {
            return Err(ApiError::new(
                ErrorCode::StaleGeneration,
                format!(
                    "stale connection generation {expected_generation} (current {cur}) for '{conn_id}'"
                ),
            ));
        }
        Ok(())
    }

    pub fn driver_for_lease(&self, lease: &ConnectionLease) -> Result<Arc<EngineDriver>, ApiError> {
        let map = self.entries.lock().unwrap();
        let entry = map.get(&lease.conn_id).ok_or_else(|| {
            ApiError::new(
                ErrorCode::ConnectionClosed,
                format!("connection '{}' is not registered", lease.conn_id),
            )
        })?;
        if entry.state == ConnectionState::Closed {
            return Err(ApiError::new(
                ErrorCode::ConnectionClosed,
                format!("connection '{}' is closed", lease.conn_id),
            ));
        }
        let cur = entry.generation.load(Ordering::SeqCst);
        if cur != lease.generation.0 {
            return Err(ApiError::new(
                ErrorCode::StaleGeneration,
                format!(
                    "stale connection generation {} (current {}) for '{}'",
                    lease.generation.0, cur, lease.conn_id
                ),
            ));
        }
        entry.driver.clone().ok_or_else(|| {
            let msg = entry
                .last_error
                .as_ref()
                .map(|d| d.detail.clone())
                .unwrap_or_else(|| format!("connection '{}' is {:?}", lease.conn_id, entry.state));
            ApiError::new(ErrorCode::ConnectionFailed, msg)
        })
    }

    pub fn lease_query(
        &self,
        conn_id: &str,
        task_id: &str,
        expected_generation: u64,
    ) -> Result<QueryLease, ApiError> {
        self.lease_query_with_backend(conn_id, task_id, expected_generation, None)
    }

    pub fn lease_query_with_backend(
        &self,
        conn_id: &str,
        task_id: &str,
        expected_generation: u64,
        backend: Option<BackendIdentity>,
    ) -> Result<QueryLease, ApiError> {
        let lease = ConnectionLease {
            conn_id: conn_id.to_string(),
            generation: ConnectionGeneration(expected_generation),
        };
        self.validate_lease(&lease)?;
        Ok(QueryLease {
            connection: lease,
            task_id: task_id.to_string(),
            backend,
        })
    }

    pub fn bump_generation(
        &self,
        conn_id: &str,
        _reason: GenerationReason,
    ) -> Result<ConnectionGeneration, ApiError> {
        let (old_gen, new_gen, driver) = {
            let map = self.entries.lock().unwrap();
            let entry = map.get(conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("connection '{conn_id}' is not registered"),
                )
            })?;
            if entry.state == ConnectionState::Closed {
                return Err(ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("connection '{conn_id}' is closed"),
                ));
            }
            let prev = entry.generation.fetch_add(1, Ordering::SeqCst);
            (
                ConnectionGeneration(prev),
                ConnectionGeneration(prev + 1),
                entry.driver.clone(),
            )
        };

        // R2-14: Fire revocation hooks FIRST while the remote driver pool still accepts `old_gen`
        // for `pg_cancel_backend` / `KILL QUERY`, then advance the driver's pool generation!
        self.notify_revoke(conn_id, old_gen, RevokeReason::StaleGeneration);
        if let Some(drv) = driver {
            drv.sync_generation(conn_id, new_gen.0);
        }
        Ok(new_gen)
    }

    pub fn close(&self, conn_id: &str) -> Result<ConnectionGeneration, ApiError> {
        let old_gen = {
            let mut map = self.entries.lock().unwrap();
            let entry = map.get_mut(conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("connection '{conn_id}' is not registered"),
                )
            })?;
            let prev = entry.generation.fetch_add(1, Ordering::SeqCst);
            entry.state = ConnectionState::Closed;
            entry.last_error = None;
            entry.driver = None;
            ConnectionGeneration(prev)
        };

        self.notify_revoke(conn_id, old_gen, RevokeReason::ConnectionClosed);
        Ok(old_gen)
    }

    /// Replaces or recovers a registered connection's configuration, environment, display name,
    /// organization metadata, and live driver. Atomically bumps `conn_generation` and revokes
    /// all tasks/capabilities bound to the old generation.
    #[allow(clippy::too_many_arguments)]
    pub fn replace_connection(
        &self,
        conn_id: &str,
        expected_generation: u64,
        name: Option<String>,
        config: DriverConnectionConfig,
        environment: Environment,
        new_driver: Arc<EngineDriver>,
    ) -> Result<(Option<Arc<EngineDriver>>, ConnectionLease, ConnectionLease), ApiError> {
        self.replace_connection_with_org(
            conn_id,
            Some(expected_generation),
            name,
            config,
            environment,
            None,
            new_driver,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn replace_connection_with_org(
        &self,
        conn_id: &str,
        expected_generation: Option<u64>,
        name: Option<String>,
        config: DriverConnectionConfig,
        environment: Environment,
        org: Option<ConnectionOrgMetadata>,
        new_driver: Arc<EngineDriver>,
    ) -> Result<(Option<Arc<EngineDriver>>, ConnectionLease, ConnectionLease), ApiError> {
        let (old_driver, old_gen, new_gen) = {
            let mut map = self.entries.lock().unwrap();
            let entry = map.get_mut(conn_id).ok_or_else(|| {
                ApiError::new(
                    ErrorCode::ConnectionClosed,
                    format!("connection '{conn_id}' is not registered"),
                )
            })?;
            let cur = entry.generation.load(Ordering::SeqCst);
            if let Some(exp) = expected_generation {
                if cur != exp {
                    return Err(ApiError::new(
                        ErrorCode::StaleGeneration,
                        format!(
                            "stale connection generation {exp} (current {cur}) for '{conn_id}'"
                        ),
                    ));
                }
            }
            let next_gen = cur + 1;
            entry.generation.store(next_gen, Ordering::SeqCst);
            let prev_driver = entry.driver.replace(Arc::clone(&new_driver));
            entry.name = name;
            entry.config = config.sanitized();
            entry.environment = environment;
            if let Some(o) = org {
                entry.group_name = o.group_name;
                entry.favorite = o.favorite;
                entry.sort_order = o.sort_order;
                if o.last_connected_at.is_some() {
                    entry.last_connected_at = o.last_connected_at;
                }
            }
            entry.state = ConnectionState::Ready;
            entry.last_error = None;
            (
                prev_driver,
                ConnectionGeneration(cur),
                ConnectionGeneration(next_gen),
            )
        };

        new_driver.sync_generation(conn_id, new_gen.0);
        self.notify_revoke(conn_id, old_gen, RevokeReason::StaleGeneration);
        Ok((
            old_driver,
            ConnectionLease {
                conn_id: conn_id.to_string(),
                generation: old_gen,
            },
            ConnectionLease {
                conn_id: conn_id.to_string(),
                generation: new_gen,
            },
        ))
    }

    /// Removes a connection entry completely and fires revocation hooks.
    pub fn remove(
        &self,
        conn_id: &str,
    ) -> Result<(Option<Arc<EngineDriver>>, ConnectionLease), ApiError> {
        let removed = {
            let mut map = self.entries.lock().unwrap();
            map.remove(conn_id)
        };
        let Some(entry) = removed else {
            return Err(ApiError::new(
                ErrorCode::ConnectionClosed,
                format!("connection '{conn_id}' is not registered"),
            ));
        };
        let old_gen = ConnectionGeneration(entry.generation.load(Ordering::SeqCst));
        self.notify_revoke(conn_id, old_gen, RevokeReason::ConnectionClosed);
        Ok((
            entry.driver,
            ConnectionLease {
                conn_id: conn_id.to_string(),
                generation: old_gen,
            },
        ))
    }

    pub fn revoke_all(&self, conn_id: &str, reason: RevokeReason) {
        let current = {
            let map = self.entries.lock().unwrap();
            map.get(conn_id)
                .map(|e| ConnectionGeneration(e.generation.load(Ordering::SeqCst)))
        };
        if let Some(gen) = current {
            self.notify_revoke(conn_id, gen, reason);
        }
    }

    fn notify_revoke(&self, conn_id: &str, generation: ConnectionGeneration, reason: RevokeReason) {
        let hooks = self.revoke_hooks.lock().unwrap().clone();
        for hook in hooks {
            hook(conn_id, generation, reason);
        }
    }
}
