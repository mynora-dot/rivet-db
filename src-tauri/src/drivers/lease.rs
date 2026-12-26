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
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database: String,
    pub username: Option<String>,
    pub read_only: bool,
    pub generation: u64,
    pub state: ConnectionState,
}

pub struct ConnectionEntry {
    pub name: Option<String>,
    pub config: DriverConnectionConfig,
    pub environment: Environment,
    pub generation: AtomicU64,
    pub state: ConnectionState,
    pub driver: Arc<EngineDriver>,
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
        if config.conn_id.trim().is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "conn_id must not be empty",
            ));
        }
        let conn_id = config.conn_id.clone();
        let entry = ConnectionEntry {
            name: None,
            config,
            environment,
            generation: AtomicU64::new(1),
            state: ConnectionState::Ready,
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

    pub fn list_connections(&self) -> Vec<ConnectionSummary> {
        let map = self.entries.lock().unwrap();
        let mut out: Vec<ConnectionSummary> = map
            .values()
            .map(|e| ConnectionSummary {
                conn_id: e.config.conn_id.clone(),
                name: e.name.clone(),
                engine: e.config.engine,
                environment: e.environment,
                host: e.config.host.clone(),
                port: e.config.port,
                database: e.config.database.clone(),
                username: e.config.username.clone(),
                read_only: e.config.read_only,
                generation: e.generation.load(Ordering::SeqCst),
                state: e.state,
            })
            .collect();
        out.sort_by(|a, b| a.conn_id.cmp(&b.conn_id));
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
        Ok(Arc::clone(&entry.driver))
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
                Arc::clone(&entry.driver),
            )
        };

        // R2-14: Fire revocation hooks FIRST while the remote driver pool still accepts `old_gen`
        // for `pg_cancel_backend` / `KILL QUERY`, then advance the driver's pool generation!
        self.notify_revoke(conn_id, old_gen, RevokeReason::StaleGeneration);
        driver.sync_generation(conn_id, new_gen.0);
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
            ConnectionGeneration(prev)
        };

        self.notify_revoke(conn_id, old_gen, RevokeReason::ConnectionClosed);
        Ok(old_gen)
    }

    /// Replaces a registered connection's configuration, environment, display name, and live driver,
    /// atomically bumping `conn_generation` and revoking all tasks/capabilities bound to the old generation.
    pub fn replace_connection(
        &self,
        conn_id: &str,
        expected_generation: u64,
        name: Option<String>,
        config: DriverConnectionConfig,
        environment: Environment,
        new_driver: Arc<EngineDriver>,
    ) -> Result<(Arc<EngineDriver>, ConnectionLease, ConnectionLease), ApiError> {
        let (old_driver, old_gen, new_gen) = {
            let mut map = self.entries.lock().unwrap();
            let entry = map.get_mut(conn_id).ok_or_else(|| {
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
            let next_gen = cur + 1;
            entry.generation.store(next_gen, Ordering::SeqCst);
            let prev_driver = std::mem::replace(&mut entry.driver, Arc::clone(&new_driver));
            entry.name = name;
            entry.config = config;
            entry.environment = environment;
            entry.state = ConnectionState::Ready;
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
    pub fn remove(&self, conn_id: &str) -> Result<(Arc<EngineDriver>, ConnectionLease), ApiError> {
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
