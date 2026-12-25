use crate::drivers::error::DriverError;
use crate::drivers::{BackendIdentity, ConnectionGeneration};
use serde::{Deserialize, Serialize};

/// Distinguishes "cancel signal issued" from "server confirmed query termination".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CancelStatus {
    Signaled,
    ConfirmedTerminated,
    AlreadyTerminal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelHandle {
    pub task_id: String,
    pub conn_id: String,
    pub generation: ConnectionGeneration,
    pub backend: Option<BackendIdentity>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelResult {
    pub task_id: String,
    pub status: CancelStatus,
    pub signaled: bool,
    pub confirmed_terminated: bool,
    pub already_terminal: bool,
    pub detail: Option<String>,
}

impl CancelResult {
    pub fn signaled(task_id: impl Into<String>, detail: Option<String>) -> Self {
        Self {
            task_id: task_id.into(),
            status: CancelStatus::Signaled,
            signaled: true,
            confirmed_terminated: false,
            already_terminal: false,
            detail,
        }
    }

    pub fn confirmed_terminated(task_id: impl Into<String>, detail: Option<String>) -> Self {
        Self {
            task_id: task_id.into(),
            status: CancelStatus::ConfirmedTerminated,
            signaled: true,
            confirmed_terminated: true,
            already_terminal: false,
            detail,
        }
    }

    pub fn already_terminal(task_id: impl Into<String>, detail: Option<String>) -> Self {
        Self {
            task_id: task_id.into(),
            status: CancelStatus::AlreadyTerminal,
            signaled: false,
            confirmed_terminated: true,
            already_terminal: true,
            detail,
        }
    }
}

/// Expected PostgreSQL backend session identity recorded when the query was leased.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PgBackendTarget {
    pub task_id: String,
    pub pid: i32,
    pub database: String,
    pub username: String,
    pub fingerprint: String,
}

/// Live `pg_stat_activity` inspection result fetched by the dedicated `control_pool`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PgObservedBackend {
    pub pid: i32,
    pub database: String,
    pub username: String,
    pub fingerprint: String,
    pub can_signal: bool,
    pub state: Option<String>,
}

/// Computes a deterministic connection-instance fingerprint binding `(database, username, server_start_time)`.
pub fn compute_pg_backend_fingerprint(
    database: &str,
    username: &str,
    server_start_time: &str,
) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let prime: u64 = 0x0000_0100_0000_01b3;
    for part in [database, username, server_start_time] {
        for &b in part.as_bytes() {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(prime);
        }
        hash ^= 0xff;
        hash = hash.wrapping_mul(prime);
    }
    format!("pgfp:{hash:016x}")
}

/// Verifies PID, database, username, server fingerprint, and signal privileges before calling `pg_cancel_backend`.
/// Returns `Ok(true)` if signaling is authorized, `Ok(false)` if backend already exited, or `Err(CancelSignalFailed)`
/// on any privilege/ownership/fingerprint violation.
pub fn verify_pg_cancel_target(
    expected: &PgBackendTarget,
    observed: Option<&PgObservedBackend>,
    caller_user: &str,
) -> Result<bool, DriverError> {
    if expected.pid <= 0 {
        return Err(DriverError::CancelSignalFailed(
            "invalid PostgreSQL backend PID (must be > 0)".into(),
        ));
    }

    let Some(obs) = observed else {
        // Backend row no longer exists in pg_stat_activity -> already terminated
        return Ok(false);
    };

    if obs.pid != expected.pid {
        return Err(DriverError::CancelSignalFailed(
            "observed PostgreSQL PID does not match leased query PID".into(),
        ));
    }
    if obs.database != expected.database {
        return Err(DriverError::CancelSignalFailed(
            "refusing cancel: backend database does not match leased query".into(),
        ));
    }
    if obs.username != expected.username || obs.username != caller_user {
        return Err(DriverError::CancelSignalFailed(
            "refusing cancel: backend belongs to a different PostgreSQL user".into(),
        ));
    }
    if obs.fingerprint != expected.fingerprint {
        return Err(DriverError::CancelSignalFailed(
            "refusing cancel: PostgreSQL backend connection fingerprint mismatch".into(),
        ));
    }
    if !obs.can_signal {
        return Err(DriverError::CancelSignalFailed(
            "insufficient PostgreSQL privilege to signal backend (requires session owner or pg_signal_backend)".into(),
        ));
    }

    Ok(true)
}

/// Expected MySQL processlist session identity recorded when the query was leased.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MysqlProcessTarget {
    pub task_id: String,
    pub processlist_id: u64,
    pub database: String,
    pub username: String,
    pub fingerprint: String,
}

/// Live `information_schema.processlist` inspection result fetched via dedicated `control_pool`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MysqlObservedProcess {
    pub id: u64,
    pub user: String,
    pub database: Option<String>,
    pub command: String,
    pub fingerprint: String,
    pub can_kill: bool,
}

/// Computes a deterministic MySQL connection-instance fingerprint binding `(database, user, server_uuid)`.
pub fn compute_mysql_backend_fingerprint(
    database: &str,
    username: &str,
    server_uuid: &str,
) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let prime: u64 = 0x0000_0100_0000_01b3;
    for part in [database, username, server_uuid] {
        for &b in part.as_bytes() {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(prime);
        }
        hash ^= 0xff;
        hash = hash.wrapping_mul(prime);
    }
    format!("myfp:{hash:016x}")
}

/// Verifies processlist ID, database, user ownership, server UUID fingerprint, and privilege
/// before issuing `KILL QUERY <id>` on MySQL's dedicated `control_pool`.
pub fn verify_mysql_kill_target(
    expected: &MysqlProcessTarget,
    observed: Option<&MysqlObservedProcess>,
    caller_user: &str,
) -> Result<bool, DriverError> {
    if expected.processlist_id == 0 {
        return Err(DriverError::CancelSignalFailed(
            "invalid MySQL processlist ID (must be > 0)".into(),
        ));
    }

    let Some(obs) = observed else {
        return Ok(false);
    };

    if obs.id != expected.processlist_id {
        return Err(DriverError::CancelSignalFailed(
            "observed MySQL processlist ID does not match leased query".into(),
        ));
    }
    if obs.user != expected.username || obs.user != caller_user {
        return Err(DriverError::CancelSignalFailed(
            "refusing KILL QUERY: MySQL process belongs to another user".into(),
        ));
    }
    if obs.database.as_deref().unwrap_or("") != expected.database {
        return Err(DriverError::CancelSignalFailed(
            "refusing KILL QUERY: MySQL process database does not match leased query".into(),
        ));
    }
    if obs.fingerprint != expected.fingerprint {
        return Err(DriverError::CancelSignalFailed(
            "refusing KILL QUERY: MySQL server instance fingerprint mismatch".into(),
        ));
    }
    if !obs.can_kill {
        return Err(DriverError::CancelSignalFailed(
            "insufficient MySQL privilege to execute KILL QUERY on target session".into(),
        ));
    }

    Ok(true)
}
