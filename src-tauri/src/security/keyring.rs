use crate::api::protocol_v1::{ApiError, ErrorCode};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use thiserror::Error;

/// Opaque credential pointer stored in `rivet_meta.db`. Never contains raw secrets.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct CredentialRef(pub String);

impl CredentialRef {
    pub fn new(kind: CredentialKind, id: impl AsRef<str>) -> Result<Self, CredentialError> {
        let trimmed = id.as_ref().trim();
        if trimmed.is_empty()
            || trimmed.len() > 128
            || !trimmed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        {
            return Err(CredentialError::InvalidRef(
                "credential ref id must be 1..=128 safe ASCII characters".into(),
            ));
        }
        Ok(Self(format!("keyring://{}/{trimmed}", kind.namespace())))
    }

    pub fn parse(raw: impl Into<String>) -> Result<Self, CredentialError> {
        let candidate = Self(raw.into());
        candidate.validate()?;
        Ok(candidate)
    }

    pub fn validate(&self) -> Result<(), CredentialError> {
        if !self.0.starts_with("keyring://") || self.0.len() <= "keyring://".len() {
            return Err(CredentialError::InvalidRef(
                "credential reference must use keyring://<namespace>/<id> format".into(),
            ));
        }
        Ok(())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CredentialKind {
    DatabasePassword,
    SshPrivateKey,
    SshPassphrase,
    SshPassword,
    TlsClientKey,
    ProxyPassword,
    AiApiKey,
    AuditMasterKey,
}

impl CredentialKind {
    pub fn namespace(self) -> &'static str {
        match self {
            Self::DatabasePassword => "db-password",
            Self::SshPrivateKey => "ssh-private-key",
            Self::SshPassphrase => "ssh-passphrase",
            Self::SshPassword => "ssh-password",
            Self::TlsClientKey => "tls-client-key",
            Self::ProxyPassword => "proxy-password",
            Self::AiApiKey => "ai-api-key",
            Self::AuditMasterKey => "audit-key",
        }
    }
}

/// Wrapper around raw secret bytes that redacts Debug output and zeroes memory on Drop.
#[derive(Clone, PartialEq, Eq)]
pub struct SecretBytes(Vec<u8>);

impl SecretBytes {
    pub fn new(bytes: Vec<u8>) -> Self {
        Self(bytes)
    }

    pub fn from_utf8(s: impl Into<String>) -> Self {
        Self(s.into().into_bytes())
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl fmt::Debug for SecretBytes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl Drop for SecretBytes {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum CredentialError {
    #[error("OS credential store unavailable: {0}")]
    StoreUnavailable(String),
    #[error("credential not found for ref '{0}'")]
    NotFound(String),
    #[error("invalid credential reference: {0}")]
    InvalidRef(String),
    #[error("invalid secret payload: {0}")]
    InvalidSecret(String),
}

impl From<CredentialError> for ApiError {
    fn from(err: CredentialError) -> Self {
        let code = match &err {
            CredentialError::StoreUnavailable(_) => ErrorCode::CredentialStoreUnavailable,
            CredentialError::NotFound(_) => ErrorCode::CredentialNotFound,
            CredentialError::InvalidRef(_) | CredentialError::InvalidSecret(_) => {
                ErrorCode::InvalidRequest
            }
        };
        ApiError::new(code, err.to_string())
    }
}

pub trait CredentialStore: Send + Sync {
    fn put(
        &self,
        kind: CredentialKind,
        reference: &CredentialRef,
        secret: SecretBytes,
    ) -> Result<(), CredentialError>;
    fn get(
        &self,
        kind: CredentialKind,
        reference: &CredentialRef,
    ) -> Result<SecretBytes, CredentialError>;
    fn delete(
        &self,
        kind: CredentialKind,
        reference: &CredentialRef,
    ) -> Result<(), CredentialError>;
    /// Checks whether the backing OS Keyring is accessible without mutating or leaking credentials.
    fn health_check(&self) -> Result<(), CredentialError>;
}

/// Production OS Keychain / Windows Credential Manager store powered by `keyring`.
pub struct OsKeyringStore {
    service_prefix: String,
}

impl OsKeyringStore {
    pub fn new(service_prefix: impl Into<String>) -> Self {
        Self {
            service_prefix: service_prefix.into(),
        }
    }

    fn entry(
        &self,
        kind: CredentialKind,
        reference: &CredentialRef,
    ) -> Result<::keyring::Entry, CredentialError> {
        reference.validate()?;
        let service = format!("{}.{}", self.service_prefix, kind.namespace());
        ::keyring::Entry::new(&service, reference.as_str())
            .map_err(|e| CredentialError::StoreUnavailable(e.to_string()))
    }
}

impl Default for OsKeyringStore {
    fn default() -> Self {
        Self::new("dev.rivetdb.client")
    }
}

impl CredentialStore for OsKeyringStore {
    fn put(
        &self,
        kind: CredentialKind,
        reference: &CredentialRef,
        secret: SecretBytes,
    ) -> Result<(), CredentialError> {
        if secret.is_empty() {
            return Err(CredentialError::InvalidSecret(
                "secret must not be empty".into(),
            ));
        }
        let entry = self.entry(kind, reference)?;
        entry
            .set_secret(secret.as_bytes())
            .map_err(|e| CredentialError::StoreUnavailable(e.to_string()))
    }

    fn get(
        &self,
        kind: CredentialKind,
        reference: &CredentialRef,
    ) -> Result<SecretBytes, CredentialError> {
        let entry = self.entry(kind, reference)?;
        match entry.get_secret() {
            Ok(bytes) => Ok(SecretBytes::new(bytes)),
            Err(::keyring::Error::NoEntry) => {
                Err(CredentialError::NotFound(reference.as_str().to_string()))
            }
            Err(e) => Err(CredentialError::StoreUnavailable(e.to_string())),
        }
    }

    fn delete(
        &self,
        kind: CredentialKind,
        reference: &CredentialRef,
    ) -> Result<(), CredentialError> {
        let entry = self.entry(kind, reference)?;
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            Err(::keyring::Error::NoEntry) => {
                Err(CredentialError::NotFound(reference.as_str().to_string()))
            }
            Err(e) => Err(CredentialError::StoreUnavailable(e.to_string())),
        }
    }

    fn health_check(&self) -> Result<(), CredentialError> {
        let probe = CredentialRef("keyring://db-password/__health_probe__".into());
        let entry = self.entry(CredentialKind::DatabasePassword, &probe)?;
        match entry.get_secret() {
            Ok(_) | Err(::keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(CredentialError::StoreUnavailable(e.to_string())),
        }
    }
}

/// Pure in-memory test mock that never persists plaintext secrets to disk or localStorage.
#[derive(Default)]
pub struct InMemoryCredentialStore {
    entries: Mutex<HashMap<(CredentialKind, String), SecretBytes>>,
    available: AtomicBool,
}

impl InMemoryCredentialStore {
    pub fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            available: AtomicBool::new(true),
        }
    }

    pub fn unavailable() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            available: AtomicBool::new(false),
        }
    }

    pub fn set_available(&self, available: bool) {
        self.available.store(available, Ordering::SeqCst);
    }

    fn ensure_available(&self) -> Result<(), CredentialError> {
        if !self.available.load(Ordering::SeqCst) {
            return Err(CredentialError::StoreUnavailable(
                "credential store is locked or unavailable".into(),
            ));
        }
        Ok(())
    }
}

impl CredentialStore for InMemoryCredentialStore {
    fn put(
        &self,
        kind: CredentialKind,
        reference: &CredentialRef,
        secret: SecretBytes,
    ) -> Result<(), CredentialError> {
        self.ensure_available()?;
        reference.validate()?;
        if secret.is_empty() {
            return Err(CredentialError::InvalidSecret(
                "secret must not be empty".into(),
            ));
        }
        self.entries
            .lock()
            .unwrap()
            .insert((kind, reference.0.clone()), secret);
        Ok(())
    }

    fn get(
        &self,
        kind: CredentialKind,
        reference: &CredentialRef,
    ) -> Result<SecretBytes, CredentialError> {
        self.ensure_available()?;
        reference.validate()?;
        self.entries
            .lock()
            .unwrap()
            .get(&(kind, reference.0.clone()))
            .cloned()
            .ok_or_else(|| CredentialError::NotFound(reference.0.clone()))
    }

    fn delete(
        &self,
        kind: CredentialKind,
        reference: &CredentialRef,
    ) -> Result<(), CredentialError> {
        self.ensure_available()?;
        reference.validate()?;
        self.entries
            .lock()
            .unwrap()
            .remove(&(kind, reference.0.clone()))
            .map(|_| ())
            .ok_or_else(|| CredentialError::NotFound(reference.0.clone()))
    }

    fn health_check(&self) -> Result<(), CredentialError> {
        self.ensure_available()
    }
}
