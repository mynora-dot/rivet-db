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
                ..Default::default()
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

#[tokio::test]
async fn p0a_connection_lifecycle_org_duplicate_recovery_and_prod_invariant() {
    use rivet_db_lib::api::connection::{
        classify_connection_error, DiagnosticCategory, ProxyConfig, SshConfig, TlsConfig, TlsMode,
    };
    use rivet_db_lib::commands::connection::{
        create_connection_with_stores, delete_connection_with_stores, discover_catalog_with_stores,
        duplicate_connection_with_stores, reconnect_connection_with_stores,
        reorder_connections_with_stores, test_connection_with_stores,
        update_connection_meta_with_stores, CreateConnectionRequest, DuplicateConnectionRequest,
        TestConnectionRequest, UpdateConnectionMetaRequest,
    };
    use rivet_db_lib::drivers::lease::ConnectionState;
    use rivet_db_lib::security::keyring::InMemoryCredentialStore;
    use rivet_db_lib::storage::meta::{Environment, MetaStore};
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("p0a_prod.db");
    let _ = rusqlite::Connection::open(&db_path).unwrap();
    let meta_path = dir.path().join("rivet_meta.db");

    let meta = MetaStore::open(&meta_path).unwrap();
    let creds = InMemoryCredentialStore::new();
    let registry = ConnectionRegistry::new();
    let cap_store = Arc::new(InMemoryCapabilityStore::new());
    {
        let cap_ref = Arc::clone(&cap_store);
        registry.on_revoke(Arc::new(move |conn_id, gen, _reason| {
            cap_ref.revoke(conn_id, gen);
        }));
    }

    // 1. Test connection: missing file produces structured non-retryable FileNotFound diagnostic
    let missing_test = test_connection_with_stores(
        &meta,
        &creds,
        TestConnectionRequest {
            conn_id: None,
            engine: EngineKind::Sqlite,
            host: None,
            port: None,
            database: dir
                .path()
                .join("does_not_exist.db")
                .to_string_lossy()
                .into_owned(),
            default_schema: None,
            username: None,
            password: None,
            read_only: true,
            use_tls: false,
            tls: None,
            ssh: None,
            proxy: None,
            tls_client_key_pem: None,
            ssh_password: None,
            ssh_private_key_pem: None,
            ssh_passphrase: None,
            proxy_password: None,
        },
    )
    .await
    .unwrap();
    assert!(!missing_test.ok);
    let diag = missing_test.diagnostic.expect("diagnostic present");
    assert_eq!(diag.category, DiagnosticCategory::FileNotFound);
    assert_eq!(diag.code, ErrorCode::FileNotFound);
    assert!(!diag.retryable);

    // 2. Test connection: valid SQLite file returns ok + discovered catalog
    let ok_test = test_connection_with_stores(
        &meta,
        &creds,
        TestConnectionRequest {
            conn_id: None,
            engine: EngineKind::Sqlite,
            host: None,
            port: None,
            database: db_path.to_string_lossy().into_owned(),
            default_schema: None,
            username: None,
            password: None,
            read_only: true,
            use_tls: false,
            tls: None,
            ssh: None,
            proxy: None,
            tls_client_key_pem: None,
            ssh_password: None,
            ssh_private_key_pem: None,
            ssh_passphrase: None,
            proxy_password: None,
        },
    )
    .await
    .unwrap();
    assert!(ok_test.ok);
    assert!(ok_test.databases.contains(&"main".to_string()));
    assert!(ok_test.schemas.contains(&"main".to_string()));

    // 3. Create PROD SQLite connection with read_only=false -> MUST force read_only=true
    let created = create_connection_with_stores(
        &registry,
        &meta,
        &creds,
        CreateConnectionRequest {
            name: "Prod Audit SQLite".into(),
            engine: EngineKind::Sqlite,
            environment: Environment::Prod,
            group_name: Some("Core".into()),
            favorite: true,
            sort_order: Some(0),
            host: None,
            port: None,
            database: db_path.to_string_lossy().into_owned(),
            default_schema: Some("main".into()),
            username: None,
            password: None,
            read_only: false,
            use_tls: false,
            tls: None,
            ssh: None,
            proxy: None,
            tls_client_key_pem: None,
            import_tls_key_from_path: false,
            ssh_password: None,
            ssh_private_key_pem: None,
            ssh_passphrase: None,
            import_ssh_key_from_path: false,
            proxy_password: None,
            source_conn_id: None,
        },
    )
    .await
    .expect("create prod sqlite");
    assert!(created.read_only, "PROD must force read_only=true");
    assert!(created.favorite);
    assert_eq!(created.group_name.as_deref(), Some("Core"));
    assert_eq!(created.state, ConnectionState::Ready);

    // 4. Discover catalog on live connection
    let cat = discover_catalog_with_stores(&registry, &created.conn_id, created.generation)
        .await
        .expect("discover catalog");
    assert!(cat.databases.contains(&"main".to_string()));

    // 5. Update org metadata does NOT bump generation
    let meta_upd = update_connection_meta_with_stores(
        &registry,
        &meta,
        UpdateConnectionMetaRequest {
            conn_id: created.conn_id.clone(),
            group_name: Some("Analytics".into()),
            favorite: false,
            sort_order: Some(5),
        },
    )
    .unwrap();
    assert_eq!(meta_upd.generation, created.generation);
    assert_eq!(meta_upd.group_name.as_deref(), Some("Analytics"));
    assert!(!meta_upd.favorite);

    // 6. Duplicate creates independent record; reorder persists order
    let dup = duplicate_connection_with_stores(
        &registry,
        &meta,
        &creds,
        DuplicateConnectionRequest {
            conn_id: created.conn_id.clone(),
            name: Some("Prod Copy".into()),
        },
    )
    .await
    .expect("duplicate connection");
    assert_ne!(dup.conn_id, created.conn_id);
    let ordered = reorder_connections_with_stores(
        &registry,
        &meta,
        &[dup.conn_id.clone(), created.conn_id.clone()],
    )
    .unwrap();
    assert_eq!(ordered[0].conn_id, dup.conn_id);

    // 7. Reconnect bumps generation and auto-revokes PROD WriteCapability
    let lease1 = ConnectionLease {
        conn_id: created.conn_id.clone(),
        generation: ConnectionGeneration(created.generation),
    };
    let scope = CapabilityScope {
        grid_write: true,
        ..Default::default()
    };
    let cap = cap_store
        .issue(UnlockRequest {
            conn_id: created.conn_id.clone(),
            generation: lease1.generation,
            owner_id: "tab-1".into(),
            window_label: "main".into(),
            scope,
            ttl: Duration::from_secs(60),
            reason: "p0a reconnect test".into(),
            ticket: "CHG-P0A".into(),
            reauth_token: ReauthToken::new("ok"),
        })
        .unwrap();
    let reconnected = reconnect_connection_with_stores(&registry, &meta, &creds, &created.conn_id)
        .await
        .expect("reconnect sqlite");
    assert_eq!(reconnected.generation, created.generation + 1);
    assert_eq!(reconnected.state, ConnectionState::Ready);
    assert!(cap_store
        .verify(&cap, &lease1, "tab-1", "main", scope)
        .is_err());

    // 8. Delete original leaves duplicate completely intact
    delete_connection_with_stores(&registry, &meta, &creds, &created.conn_id)
        .await
        .unwrap();
    assert!(registry.get_summary(&dup.conn_id).is_ok());

    // 9. TLS missing CA file validation & error diagnostic secret redaction
    let bad_tls = TlsConfig {
        enabled: true,
        mode: TlsMode::VerifyCa,
        ca_cert_path: Some(
            dir.path()
                .join("missing-ca.pem")
                .to_string_lossy()
                .into_owned(),
        ),
        ..Default::default()
    };
    assert_eq!(
        bad_tls.validate().unwrap_err().code,
        ErrorCode::TlsConfigInvalid
    );

    let bad_ssh = SshConfig {
        enabled: true,
        host: Some("".into()),
        ..Default::default()
    };
    assert_eq!(
        bad_ssh.validate().unwrap_err().code,
        ErrorCode::SshTunnelFailed
    );

    let bad_proxy = ProxyConfig {
        enabled: true,
        host: Some("".into()),
        ..Default::default()
    };
    assert_eq!(
        bad_proxy.validate().unwrap_err().code,
        ErrorCode::ProxyFailed
    );

    let diag_scrub = classify_connection_error(
        "connect",
        "postgres://admin:TopSecret123@db.internal:5432/prod password authentication failed",
        EngineKind::Postgres,
    );
    assert_eq!(diag_scrub.category, DiagnosticCategory::AuthFailed);
    assert!(!diag_scrub.detail.contains("TopSecret123"));
}

#[tokio::test]
async fn p0a_real_http_connect_and_socks5_proxy_tunnels_forward_tcp_and_reject_bad_auth() {
    use rivet_db_lib::api::connection::{ProxyConfig, ProxyKind};
    use rivet_db_lib::drivers::tunnel::establish_proxy_tunnel;
    use rivet_db_lib::security::keyring::SecretBytes;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    // Echo target server
    let echo_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let echo_port = echo_listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = echo_listener.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 64];
                if let Ok(n) = s.read(&mut buf).await {
                    if n > 0 {
                        let _ = s.write_all(&buf[..n]).await;
                    }
                }
            });
        }
    });

    // Local HTTP CONNECT proxy requiring auth
    let http_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http_port = http_listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut client, _)) = http_listener.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                let Ok(n) = client.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                // Base64("ops:p@ss") == "b3BzOnBAc3M="
                if !req.contains("Proxy-Authorization: Basic b3BzOnBAc3M=") {
                    let _ = client
                        .write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
                        .await;
                    return;
                }
                let Ok(mut target) = tokio::net::TcpStream::connect(("127.0.0.1", echo_port)).await
                else {
                    return;
                };
                let _ = client
                    .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    .await;
                let _ = tokio::io::copy_bidirectional(&mut client, &mut target).await;
            });
        }
    });

    // Bad HTTP proxy auth fails with ProxyFailed and never echoes secret
    let bad_http = establish_proxy_tunnel(
        &ProxyConfig {
            enabled: true,
            kind: ProxyKind::Http,
            host: Some("127.0.0.1".into()),
            port: http_port,
            username: Some("ops".into()),
            auth_ref: None,
        },
        Some(&SecretBytes::from_utf8("WrongSecretXYZ")),
        "127.0.0.1",
        echo_port,
    )
    .await;
    let err = bad_http.err().expect("bad auth must fail");
    assert_eq!(err.error_code(), ErrorCode::ProxyFailed);
    assert!(!err.to_string().contains("WrongSecretXYZ"));

    // Valid HTTP CONNECT proxy forwards echo bytes end-to-end
    let mut http_tunnel = establish_proxy_tunnel(
        &ProxyConfig {
            enabled: true,
            kind: ProxyKind::Http,
            host: Some("127.0.0.1".into()),
            port: http_port,
            username: Some("ops".into()),
            auth_ref: None,
        },
        Some(&SecretBytes::from_utf8("p@ss")),
        "127.0.0.1",
        echo_port,
    )
    .await
    .expect("http proxy tunnel should succeed");
    {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", http_tunnel.local_port()))
            .await
            .unwrap();
        s.write_all(b"ping-http").await.unwrap();
        let mut out = [0u8; 9];
        s.read_exact(&mut out).await.unwrap();
        assert_eq!(&out, b"ping-http");
    }
    http_tunnel.shutdown();

    // Local SOCKS5 proxy (no auth)
    let socks_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let socks_port = socks_listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut client, _)) = socks_listener.accept().await {
            tokio::spawn(async move {
                let mut g = [0u8; 3];
                if client.read_exact(&mut g).await.is_err() {
                    return;
                }
                let _ = client.write_all(&[0x05, 0x00]).await;
                let mut req = [0u8; 10];
                if client.read_exact(&mut req).await.is_err() {
                    return;
                }
                let Ok(mut target) = tokio::net::TcpStream::connect(("127.0.0.1", echo_port)).await
                else {
                    return;
                };
                let _ = client
                    .write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0])
                    .await;
                let _ = tokio::io::copy_bidirectional(&mut client, &mut target).await;
            });
        }
    });

    let mut socks_tunnel = establish_proxy_tunnel(
        &ProxyConfig {
            enabled: true,
            kind: ProxyKind::Socks5,
            host: Some("127.0.0.1".into()),
            port: socks_port,
            username: None,
            auth_ref: None,
        },
        None,
        "127.0.0.1",
        echo_port,
    )
    .await
    .expect("socks5 proxy tunnel should succeed");
    {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", socks_tunnel.local_port()))
            .await
            .unwrap();
        s.write_all(b"ping-s5").await.unwrap();
        let mut out = [0u8; 7];
        s.read_exact(&mut out).await.unwrap();
        assert_eq!(&out, b"ping-s5");
    }
    socks_tunnel.shutdown();
}

#[tokio::test]
async fn closed_startup_connection_can_be_edited_manually_connected_and_closed_cleanly() {
    use rivet_db_lib::commands::connection::{
        reconnect_connection_with_stores, update_connection_with_stores, UpdateConnectionRequest,
    };
    use rivet_db_lib::drivers::lease::{ConnectionOrgMetadata, ConnectionState};
    use rivet_db_lib::security::keyring::InMemoryCredentialStore;
    use rivet_db_lib::storage::meta::{Environment, MetaStore, NewConnectionRecord};

    let tmp = std::env::temp_dir().join(format!("rivet-manual-conn-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).unwrap();
    let meta = MetaStore::open(tmp.join("meta.db")).unwrap();
    let creds = InMemoryCredentialStore::new();
    let registry = ConnectionRegistry::new();

    let db_path = tmp.join("manual.db");
    {
        let c = rusqlite::Connection::open(&db_path).unwrap();
        c.execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY);")
            .unwrap();
    }

    let rec = meta
        .ensure_connection_with_id(
            "manual-sqlite",
            NewConnectionRecord {
                name: "Manual SQLite".into(),
                engine: EngineKind::Sqlite,
                environment: Environment::Dev,
                group_name: None,
                default_schema: Some("main".into()),
                favorite: false,
                sort_order: 0,
                host: None,
                port: None,
                database_name: db_path.to_string_lossy().into_owned(),
                username: None,
                credential_ref: None,
                tls_config_json: "{}".into(),
                ssh_config_json: "{}".into(),
                proxy_config_json: "{}".into(),
                readonly_default: false,
            },
        )
        .unwrap();

    // 1. Register as Closed on startup (no live driver)
    let lease1 = registry
        .register_with_metadata(
            DriverConnectionConfig {
                conn_id: rec.id.clone(),
                engine: EngineKind::Sqlite,
                database: rec.database_name.clone(),
                default_schema: Some("main".into()),
                read_only: false,
                ..Default::default()
            },
            Environment::Dev,
            Some(rec.name.clone()),
            ConnectionOrgMetadata::default(),
            ConnectionState::Closed,
            None,
            None,
        )
        .unwrap();
    assert_eq!(
        registry.get_summary(&rec.id).unwrap().state,
        ConnectionState::Closed
    );
    assert_eq!(
        registry.validate_lease(&lease1).unwrap_err().code,
        ErrorCode::ConnectionClosed
    );

    // 2. Manual connect transitions Closed -> Ready and bumps generation
    let connected = reconnect_connection_with_stores(&registry, &meta, &creds, &rec.id)
        .await
        .expect("manual connect should succeed");
    assert_eq!(connected.state, ConnectionState::Ready);
    assert_eq!(connected.generation, 2);

    // 3. Explicit close returns to Closed and clears last_error
    registry.close(&rec.id).unwrap();
    let closed = registry.get_summary(&rec.id).unwrap();
    assert_eq!(closed.state, ConnectionState::Closed);
    assert!(closed.last_error.is_none());

    // 4. Editing a Closed connection succeeds when generation matches (and rejects stale generation)
    let stale_err = update_connection_with_stores(
        &registry,
        &meta,
        &creds,
        UpdateConnectionRequest {
            conn_id: rec.id.clone(),
            generation: closed.generation - 1,
            name: "Renamed".into(),
            engine: EngineKind::Sqlite,
            environment: Environment::Dev,
            group_name: None,
            favorite: Some(false),
            sort_order: Some(0),
            host: None,
            port: None,
            database: db_path.to_string_lossy().into_owned(),
            default_schema: Some("main".into()),
            username: None,
            password: None,
            read_only: false,
            use_tls: false,
            tls: None,
            ssh: None,
            proxy: None,
            tls_client_key_pem: None,
            import_tls_key_from_path: false,
            ssh_password: None,
            ssh_private_key_pem: None,
            ssh_passphrase: None,
            import_ssh_key_from_path: false,
            proxy_password: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(stale_err.code, ErrorCode::StaleGeneration);

    let edited = update_connection_with_stores(
        &registry,
        &meta,
        &creds,
        UpdateConnectionRequest {
            conn_id: rec.id.clone(),
            generation: closed.generation,
            name: "Manual SQLite Renamed".into(),
            engine: EngineKind::Sqlite,
            environment: Environment::Dev,
            group_name: None,
            favorite: Some(true),
            sort_order: Some(0),
            host: None,
            port: None,
            database: db_path.to_string_lossy().into_owned(),
            default_schema: Some("main".into()),
            username: None,
            password: None,
            read_only: false,
            use_tls: false,
            tls: None,
            ssh: None,
            proxy: None,
            tls_client_key_pem: None,
            import_tls_key_from_path: false,
            ssh_password: None,
            ssh_private_key_pem: None,
            ssh_passphrase: None,
            import_ssh_key_from_path: false,
            proxy_password: None,
        },
    )
    .await
    .expect("editing a closed connection should succeed");
    assert_eq!(edited.name.as_deref(), Some("Manual SQLite Renamed"));
    assert_eq!(edited.state, ConnectionState::Ready);
}
