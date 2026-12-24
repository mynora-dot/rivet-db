use crate::api::connection::{parse_connection_uri, ParseUriRequest, ParsedConnection};
use crate::api::protocol_v1::ApiError;
use crate::drivers::lease::ConnectionRegistry;
use crate::drivers::{ConnectionGeneration, ConnectionLease};
use crate::security::capability::{
    CapabilityScope, CapabilityStore, ReauthToken, UnlockProdRequest, UnlockRequest,
    WriteCapabilityResponse, MAX_CAPABILITY_TTL,
};
use crate::security::keyring::CredentialStore;
use std::sync::Arc;
use std::time::Duration;
use tauri::{State, WebviewWindow};

#[tauri::command]
pub fn connection_parse_uri(request: ParseUriRequest) -> Result<ParsedConnection, ApiError> {
    parse_connection_uri(&request)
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
