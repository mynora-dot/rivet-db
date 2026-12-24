use rivet_db_lib::api::connection::{parse_connection_uri, CredentialInputKind, ParseUriRequest};
use rivet_db_lib::api::protocol_v1::ErrorCode;
use rivet_db_lib::drivers::lease::{ConnectionRegistry, GenerationReason};
use rivet_db_lib::drivers::sqlite::SqliteDriver;
use rivet_db_lib::drivers::{
    ConnectionGeneration, ConnectionLease, DriverConnectionConfig, EngineDriver, EngineKind,
};
use rivet_db_lib::security::capability::{
    CapabilityScope, CapabilityStore, InMemoryCapabilityStore, ReauthToken, UnlockRequest,
};
use std::sync::Arc;
use std::time::Duration;

#[test]
fn uri_parser_handles_postgres_mysql_sqlite_ipv6_windows_and_tls() {
    // 1. PostgreSQL with IPv6 + TLS + encoded username & password
    let pg = parse_connection_uri(&ParseUriRequest {
        raw_uri: "postgres://ops%2Buser:S3cr3t%21Pass@[::1]:5433/prod_orders?sslmode=verify-full"
            .into(),
    })
    .expect("valid postgres IPv6 URI");
    assert_eq!(pg.engine, EngineKind::Postgres);
    assert_eq!(pg.username.as_deref(), Some("ops+user"));
    assert_eq!(pg.host.as_deref(), Some("::1"));
    assert_eq!(pg.port, Some(5433));
    assert_eq!(pg.database, "prod_orders");
    assert!(pg.use_tls);
    assert!(pg.credential_input.provided);
    assert_eq!(
        pg.credential_input.kind,
        CredentialInputKind::DatabasePassword
    );

    // 2. MySQL with default port and ssl-mode=REQUIRED
    let my = parse_connection_uri(&ParseUriRequest {
        raw_uri: "mysql://root@db.internal/analytics?ssl-mode=REQUIRED".into(),
    })
    .expect("valid mysql URI");
    assert_eq!(my.engine, EngineKind::Mysql);
    assert_eq!(my.host.as_deref(), Some("db.internal"));
    assert_eq!(my.port, Some(3306));
    assert_eq!(my.database, "analytics");
    assert!(my.use_tls);
    assert!(!my.credential_input.provided);
    assert_eq!(my.credential_input.kind, CredentialInputKind::None);

    // 3. Windows SQLite drive path (must NOT mangle into //C:/...)
    let win_sq = parse_connection_uri(&ParseUriRequest {
        raw_uri: "sqlite:///C:/Users/dev/sample_ecommerce.db".into(),
    })
    .expect("valid windows sqlite URI");
    assert_eq!(win_sq.engine, EngineKind::Sqlite);
    assert_eq!(win_sq.database, "C:/Users/dev/sample_ecommerce.db");
    assert!(!win_sq.use_tls);

    let win_sq2 = parse_connection_uri(&ParseUriRequest {
        raw_uri: "sqlite://C:/data/rivet.db".into(),
    })
    .expect("valid windows sqlite two-slash URI");
    assert_eq!(win_sq2.database, "C:/data/rivet.db");
}

#[test]
fn uri_parser_rejects_malformed_percent_without_echoing_password() {
    let secret = "SuperSecretPwd999";
    let err = parse_connection_uri(&ParseUriRequest {
        raw_uri: format!("mysql://admin:{secret}%ZZ@prod.internal:3306/orders"),
    })
    .unwrap_err();

    assert_eq!(err.code, ErrorCode::InvalidUri);
    assert!(
        !err.message.contains(secret),
        "error message MUST NEVER echo password fragment: {}",
        err.message
    );
    assert!(
        !err.message.contains("%ZZ"),
        "error message should only name failing segment: {}",
        err.message
    );
    assert!(err.message.contains("password"));

    // Also reject invalid port and unbracketed IPv6
    let bad_port = parse_connection_uri(&ParseUriRequest {
        raw_uri: "postgres://user@localhost:99999/db".into(),
    })
    .unwrap_err();
    assert_eq!(bad_port.code, ErrorCode::InvalidUri);

    let bad_ipv6 = parse_connection_uri(&ParseUriRequest {
        raw_uri: "postgres://user@::1:5432/db".into(),
    })
    .unwrap_err();
    assert_eq!(bad_ipv6.code, ErrorCode::InvalidUri);
}

#[test]
fn connection_registry_enforces_generation_lifecycle_and_revokes_capabilities() {
    let registry = ConnectionRegistry::new();
    let cap_store = Arc::new(InMemoryCapabilityStore::new());

    // Wire registry revocation hook directly into CapabilityStore
    {
        let cap_ref = Arc::clone(&cap_store);
        registry.on_revoke(Arc::new(move |conn_id, gen, _reason| {
            cap_ref.revoke(conn_id, gen);
        }));
    }

    let driver = Arc::new(EngineDriver::Sqlite(SqliteDriver::new()));
    let lease1 = registry
        .register(
            DriverConnectionConfig {
                conn_id: "sqlite-prod-mirror".into(),
                engine: EngineKind::Sqlite,
                host: None,
                port: None,
                database: ":memory:".into(),
                username: None,
                credential_ref: None,
                ephemeral_uri: None,
                read_only: true,
            },
            driver,
        )
        .expect("register connection");
    assert_eq!(lease1.generation, ConnectionGeneration(1));
    registry.validate_lease(&lease1).expect("gen 1 valid");

    // Issue write capability bound to gen 1
    let grid_scope = CapabilityScope {
        grid_write: true,
        ..Default::default()
    };
    let cap = cap_store
        .issue(UnlockRequest {
            conn_id: "sqlite-prod-mirror".into(),
            generation: lease1.generation,
            owner_id: "tab-1".into(),
            window_label: "main".into(),
            scope: grid_scope,
            ttl: Duration::from_secs(60),
            reason: "verified edit".into(),
            ticket: "CHG-1001".into(),
            reauth_token: ReauthToken::new("ok-reauth"),
        })
        .unwrap();
    cap_store
        .verify(&cap, &lease1, "tab-1", "main", grid_scope)
        .expect("capability valid before reconnect");

    // Bump generation (e.g. reconnect / credentials rotated) -> old lease & capability invalidated
    let gen2 = registry
        .bump_generation("sqlite-prod-mirror", GenerationReason::Reconnect)
        .unwrap();
    assert_eq!(gen2, ConnectionGeneration(2));

    let stale_err = registry.validate_lease(&lease1).unwrap_err();
    assert_eq!(stale_err.code, ErrorCode::StaleGeneration);

    let stale_query = registry
        .lease_query("sqlite-prod-mirror", "task-old", 1)
        .unwrap_err();
    assert_eq!(stale_query.code, ErrorCode::StaleGeneration);

    // Capability bound to gen 1 was revoked automatically
    assert!(cap_store
        .verify(&cap, &lease1, "tab-1", "main", grid_scope)
        .is_err());

    // New gen 2 lease works
    let lease2 = ConnectionLease {
        conn_id: "sqlite-prod-mirror".into(),
        generation: gen2,
    };
    registry.validate_lease(&lease2).expect("gen 2 valid");

    // Close connection -> subsequent lease validation fails with CONNECTION_CLOSED
    registry.close("sqlite-prod-mirror").unwrap();
    let closed_err = registry.validate_lease(&lease2).unwrap_err();
    assert_eq!(closed_err.code, ErrorCode::ConnectionClosed);
}
