use rivet_db_lib::api::protocol_v1::{ApiError, ErrorCode};
use rivet_db_lib::drivers::{ConnectionGeneration, ConnectionLease};
use rivet_db_lib::security::capability::{
    CapabilityScope, CapabilityStore, InMemoryCapabilityStore, ReauthToken, SecurityError,
    UnlockRequest, MAX_CAPABILITY_TTL,
};
use rivet_db_lib::security::keyring::{
    CredentialError, CredentialKind, CredentialRef, CredentialStore, InMemoryCredentialStore,
    SecretBytes,
};
use std::thread;
use std::time::Duration;

fn base_unlock_request(ttl: Duration) -> UnlockRequest {
    UnlockRequest {
        conn_id: "prod-pg-1".into(),
        generation: ConnectionGeneration(1),
        owner_id: "tab-orders".into(),
        window_label: "main".into(),
        scope: CapabilityScope {
            grid_write: true,
            sql_write: false,
            ddl: false,
            import: false,
            export_unmasked: false,
        },
        ttl,
        reason: "hotfix order status mismatch".into(),
        ticket: "INC-2026-8841".into(),
        reauth_token: ReauthToken::new("os-biometric-verified-secret-token"),
    }
}

#[test]
fn capability_verifies_generation_owner_window_scope_expiry_and_revoke() {
    let store = InMemoryCapabilityStore::new();
    let lease = ConnectionLease {
        conn_id: "prod-pg-1".into(),
        generation: ConnectionGeneration(1),
    };
    let grid_scope = CapabilityScope {
        grid_write: true,
        ..Default::default()
    };

    let cap = store
        .issue(base_unlock_request(Duration::from_secs(60)))
        .expect("valid unlock request should issue capability");

    // 1. Happy path succeeds
    store
        .verify(&cap, &lease, "tab-orders", "main", grid_scope)
        .expect("matching lease/owner/window/scope should pass");

    // 2. Wrong generation -> STALE_GENERATION
    let stale_lease = ConnectionLease {
        conn_id: "prod-pg-1".into(),
        generation: ConnectionGeneration(2),
    };
    let err = store
        .verify(&cap, &stale_lease, "tab-orders", "main", grid_scope)
        .unwrap_err();
    assert!(matches!(err, SecurityError::StaleGeneration { .. }));
    assert_eq!(ApiError::from(err).code, ErrorCode::StaleGeneration);

    // 3. Wrong owner -> FORBIDDEN
    let err = store
        .verify(&cap, &lease, "tab-other", "main", grid_scope)
        .unwrap_err();
    assert!(matches!(err, SecurityError::Forbidden(_)));

    // 4. Wrong window -> FORBIDDEN
    let err = store
        .verify(&cap, &lease, "tab-orders", "popup-2", grid_scope)
        .unwrap_err();
    assert!(matches!(err, SecurityError::Forbidden(_)));

    // 5. Escalated scope -> UNSUPPORTED_CAPABILITY
    let ddl_scope = CapabilityScope {
        ddl: true,
        ..Default::default()
    };
    let err = store
        .verify(&cap, &lease, "tab-orders", "main", ddl_scope)
        .unwrap_err();
    assert_eq!(err, SecurityError::InsufficientScope);
    assert_eq!(ApiError::from(err).code, ErrorCode::UnsupportedCapability);

    // 6. Revocation invalidates capability immediately
    store.revoke("prod-pg-1", ConnectionGeneration(1));
    let err = store
        .verify(&cap, &lease, "tab-orders", "main", grid_scope)
        .unwrap_err();
    assert!(matches!(err, SecurityError::Forbidden(_)));
    assert_eq!(store.active_count(), 0);

    // 7. Monotonic Instant expiry rejects expired capability automatically
    let short_cap = store
        .issue(base_unlock_request(Duration::from_millis(25)))
        .expect("short ttl capability");
    thread::sleep(Duration::from_millis(45));
    let err = store
        .verify(&short_cap, &lease, "tab-orders", "main", grid_scope)
        .unwrap_err();
    assert!(matches!(err, SecurityError::Forbidden(_)));
    assert_eq!(store.active_count(), 0);
}

#[test]
fn unlock_rejects_excessive_ttl_missing_reauth_and_redacts_debug_logs() {
    let store = InMemoryCapabilityStore::new();

    // TTL above 15 minutes rejected
    let too_long = base_unlock_request(MAX_CAPABILITY_TTL + Duration::from_secs(1));
    assert!(matches!(
        store.issue(too_long),
        Err(SecurityError::InvalidRequest(_))
    ));

    // Missing reauth token rejected
    let mut no_reauth = base_unlock_request(Duration::from_secs(60));
    no_reauth.reauth_token = ReauthToken::new("   ");
    assert!(matches!(
        store.issue(no_reauth),
        Err(SecurityError::Forbidden(_))
    ));

    // ReauthToken and SecretBytes Debug output never leaks plaintext secret
    let reauth = ReauthToken::new("SUPER-SECRET-REAUTH-999");
    assert_eq!(format!("{reauth:?}"), "[REDACTED]");
    assert!(!format!("{reauth:?}").contains("SUPER-SECRET"));

    let secret = SecretBytes::from_utf8("MY-PROD-DB-PASSWORD-123");
    assert_eq!(format!("{secret:?}"), "[REDACTED]");
    assert!(!format!("{secret:?}").contains("MY-PROD-DB-PASSWORD"));
}

#[test]
fn keyring_mock_enforces_ref_validation_and_unavailable_error_code() {
    let store = InMemoryCredentialStore::new();
    let cref = CredentialRef::new(CredentialKind::DatabasePassword, "prod-pg-1")
        .expect("valid credential ref");
    assert_eq!(cref.as_str(), "keyring://db-password/prod-pg-1");

    // Put / Get / Delete lifecycle in memory only
    store
        .put(
            CredentialKind::DatabasePassword,
            &cref,
            SecretBytes::from_utf8("s3cr3t-pass"),
        )
        .expect("put secret");
    let loaded = store
        .get(CredentialKind::DatabasePassword, &cref)
        .expect("get secret");
    assert_eq!(loaded.as_bytes(), b"s3cr3t-pass");

    store
        .delete(CredentialKind::DatabasePassword, &cref)
        .expect("delete secret");
    let not_found = store
        .get(CredentialKind::DatabasePassword, &cref)
        .unwrap_err();
    assert!(matches!(not_found, CredentialError::NotFound(_)));
    assert_eq!(
        ApiError::from(not_found).code,
        ErrorCode::CredentialNotFound
    );

    // Unavailable keyring returns canonical CREDENTIAL_STORE_UNAVAILABLE (no fallback to disk)
    let locked = InMemoryCredentialStore::unavailable();
    let err = locked
        .put(
            CredentialKind::AiApiKey,
            &CredentialRef::new(CredentialKind::AiApiKey, "openai-default").unwrap(),
            SecretBytes::from_utf8("sk-live-secret"),
        )
        .unwrap_err();
    assert!(matches!(err, CredentialError::StoreUnavailable(_)));
    assert_eq!(
        ApiError::from(err).code,
        ErrorCode::CredentialStoreUnavailable
    );
}

#[test]
fn conn_unlock_prod_flow_enforces_keyring_generation_and_token_reverification() {
    use rivet_db_lib::commands::connection::unlock_prod_with_stores;
    use rivet_db_lib::drivers::lease::{ConnectionRegistry, GenerationReason};
    use rivet_db_lib::drivers::postgres::PostgresDriver;
    use rivet_db_lib::drivers::{DriverConnectionConfig, EngineDriver, EngineKind};
    use rivet_db_lib::security::capability::{CapabilityScopeDto, UnlockProdRequest};
    use std::sync::Arc;

    let registry = ConnectionRegistry::new();
    let cap_store = Arc::new(InMemoryCapabilityStore::new());
    {
        let cap_ref = Arc::clone(&cap_store);
        registry.on_revoke(Arc::new(move |conn_id, gen, _| {
            cap_ref.revoke(conn_id, gen);
        }));
    }

    let lease = registry
        .register(
            DriverConnectionConfig {
                conn_id: "prod-pg-orders".into(),
                engine: EngineKind::Postgres,
                host: Some("db.prod.internal".into()),
                port: Some(5432),
                database: "orders".into(),
                username: Some("ops_ro".into()),
                credential_ref: Some("keyring://db-password/prod-pg-orders".into()),
                ephemeral_uri: None,
                read_only: true,
                ..Default::default()
            },
            Arc::new(EngineDriver::Postgres(PostgresDriver::new())),
        )
        .unwrap();

    let raw_reauth = "MY_SUPER_SECRET_BIOMETRIC_TOKEN_999";
    let unlock_req = UnlockProdRequest {
        conn_id: "prod-pg-orders".into(),
        generation: 1,
        owner_id: "tab-orders".into(),
        reason: "fix stuck invoice settlement".into(),
        ticket: "INC-9001".into(),
        reauth_token: raw_reauth.into(),
        scopes: Some(CapabilityScopeDto {
            grid_write: true,
            sql_write: false,
            ddl: false,
            import: false,
            export_unmasked: false,
        }),
        ttl_seconds: Some(900),
    };

    // 1. Keyring unavailable -> blocks unlock with CREDENTIAL_STORE_UNAVAILABLE
    let locked_kr = InMemoryCredentialStore::unavailable();
    let err = unlock_prod_with_stores(
        "main",
        &registry,
        &locked_kr,
        cap_store.as_ref(),
        unlock_req.clone(),
    )
    .unwrap_err();
    assert_eq!(err.code, ErrorCode::CredentialStoreUnavailable);

    // 2. Valid unlock returns opaque token containing ZERO secret bytes
    let ok_kr = InMemoryCredentialStore::new();
    let resp = unlock_prod_with_stores("main", &registry, &ok_kr, cap_store.as_ref(), unlock_req)
        .expect("unlock_prod_with_stores should succeed");
    assert_eq!(resp.conn_id, "prod-pg-orders");
    assert_eq!(resp.generation, 1);
    assert_eq!(resp.expires_in_seconds, 900);
    assert!(!resp.token.contains(raw_reauth));

    // 3. Write entry re-verifies opaque token strictly
    let grid_scope = CapabilityScope {
        grid_write: true,
        ..Default::default()
    };
    cap_store
        .verify_token(&resp.token, &lease, "tab-orders", "main", grid_scope)
        .expect("valid token passes write re-verification");

    // Wrong window denied
    let wrong_win = cap_store
        .verify_token(&resp.token, &lease, "tab-orders", "other-win", grid_scope)
        .unwrap_err();
    assert_eq!(ApiError::from(wrong_win).code, ErrorCode::Forbidden);

    // Reconnect bumps generation -> auto-revokes token
    registry
        .bump_generation("prod-pg-orders", GenerationReason::Reconnect)
        .unwrap();
    let after_reconnect = cap_store
        .verify_token(&resp.token, &lease, "tab-orders", "main", grid_scope)
        .unwrap_err();
    assert_eq!(ApiError::from(after_reconnect).code, ErrorCode::Forbidden);
}

#[test]
fn desktop_unlock_request_never_deserializes_an_identity_assertion() {
    use rivet_db_lib::security::capability::UnlockProdRequest;
    let req: UnlockProdRequest = serde_json::from_value(serde_json::json!({
        "connId":"prod", "generation":1, "ownerId":"tab", "reason":"change", "ticket":"T-001", "reauthToken":"legacy-input"
    })).unwrap();
    assert!(req.reauth_token.is_empty());
}
