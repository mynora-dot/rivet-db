use rivet_db_lib::api::protocol_v1::ErrorCode;
use rivet_db_lib::commands::redis::{
    connect_redis_with_stores, exec_redis_with_stores, scan_redis_with_stores, RedisConnectRequest,
    RedisExecRequest, RedisScanRequest,
};
use rivet_db_lib::drivers::redis::{encode_resp2_command, RedisWorkbenchRegistry};
use rivet_db_lib::drivers::ConnectionGeneration;
use rivet_db_lib::security::capability::{
    CapabilityScope, CapabilityStore, InMemoryCapabilityStore, ReauthToken, UnlockRequest,
};
use rivet_db_lib::security::keyring::InMemoryCredentialStore;
use rivet_db_lib::storage::meta::Environment;
use std::collections::HashSet;
use std::time::Duration;

#[tokio::test]
async fn t4_04_redis_scan_pagination_command_allowlist_and_prod_write_capability() {
    // 1. Exact RESP2 wire encoding
    assert_eq!(
        encode_resp2_command(&["SET".into(), "k".into(), "v".into()]),
        b"*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$1\r\nv\r\n"
    );

    let reg = RedisWorkbenchRegistry::new();
    let creds = InMemoryCredentialStore::new();
    let caps = InMemoryCapabilityStore::new();

    // 2. Multi-page cursor SCAN across ALL 15 built-in sandbox keys (0 duplicates, 0 dropped)
    let mut cursor = "0".to_string();
    let mut seen = HashSet::new();
    let mut pages = 0usize;
    loop {
        let page = scan_redis_with_stores(
            &reg,
            &creds,
            RedisScanRequest {
                session_id: "redis-sandbox".into(),
                cursor: cursor.clone(),
                pattern: "*".into(),
                count: 5,
            },
        )
        .await
        .expect("cursor SCAN should succeed");
        pages += 1;
        for item in page.items {
            assert!(
                seen.insert(item.key.clone()),
                "SCAN returned duplicate key {}",
                item.key
            );
        }
        cursor = page.next_cursor;
        if cursor == "0" {
            break;
        }
        assert!(pages <= 10, "SCAN cursor must terminate");
    }
    assert_eq!(
        pages, 3,
        "15 keys with count=5 must paginate across 3 pages"
    );
    assert_eq!(seen.len(), 15, "all 15 sandbox keys must be visited");

    // 3. STAGING session blocks KEYS *, SUBSCRIBE, BLPOP, FLUSHALL, and unknown commands!
    let keys_err = exec_redis_with_stores(
        "main",
        &reg,
        &creds,
        &caps,
        RedisExecRequest {
            session_id: "redis-sandbox".into(),
            owner_id: "tab-redis".into(),
            command_line: "KEYS *".into(),
            write_capability: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(keys_err.code, ErrorCode::Forbidden);

    let pubsub_err = exec_redis_with_stores(
        "main",
        &reg,
        &creds,
        &caps,
        RedisExecRequest {
            session_id: "redis-sandbox".into(),
            owner_id: "tab-redis".into(),
            command_line: "SUBSCRIBE orders".into(),
            write_capability: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(pubsub_err.code, ErrorCode::UnsupportedCapability);

    let blpop_err = exec_redis_with_stores(
        "main",
        &reg,
        &creds,
        &caps,
        RedisExecRequest {
            session_id: "redis-sandbox".into(),
            owner_id: "tab-redis".into(),
            command_line: "BLPOP queue:order:webhooks 5".into(),
            write_capability: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(blpop_err.code, ErrorCode::UnsupportedCapability);

    let flush_err = exec_redis_with_stores(
        "main",
        &reg,
        &creds,
        &caps,
        RedisExecRequest {
            session_id: "redis-sandbox".into(),
            owner_id: "tab-redis".into(),
            command_line: "FLUSHALL".into(),
            write_capability: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(flush_err.code, ErrorCode::Forbidden);

    let unknown_err = exec_redis_with_stores(
        "main",
        &reg,
        &creds,
        &caps,
        RedisExecRequest {
            session_id: "redis-sandbox".into(),
            owner_id: "tab-redis".into(),
            command_line: "FOOBAR_UNKNOWN 123".into(),
            write_capability: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(
        unknown_err.code,
        ErrorCode::UnsupportedCapability,
        "unknown Redis command MUST fail closed, never fake OK"
    );

    // 4. PROD Redis session enforces read_only=true and requires backend WriteCapability for SET/DEL!
    let prod = connect_redis_with_stores(
        &reg,
        &creds,
        RedisConnectRequest {
            name: "Prod Redis".into(),
            host: "127.0.0.1".into(),
            port: 6379,
            db: 0,
            environment: Environment::Prod,
            password: None,
            read_only: false, // PROD MUST override to true!
            sandbox: true,
        },
    )
    .await
    .unwrap();
    assert!(
        prod.read_only,
        "PROD Redis session MUST enforce read_only=true"
    );

    // Write without capability -> FORBIDDEN
    let no_cap_err = exec_redis_with_stores(
        "main",
        &reg,
        &creds,
        &caps,
        RedisExecRequest {
            session_id: prod.session_id.clone(),
            owner_id: "tab-redis".into(),
            command_line: "SET audit:test ok".into(),
            write_capability: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(no_cap_err.code, ErrorCode::Forbidden);

    // Issue capability -> SET succeeds -> revoke -> DEL rejected!
    let cap = caps
        .issue(UnlockRequest {
            conn_id: prod.session_id.clone(),
            generation: ConnectionGeneration(prod.generation),
            owner_id: "tab-redis".into(),
            window_label: "main".into(),
            scope: CapabilityScope {
                sql_write: true,
                ..Default::default()
            },
            ttl: Duration::from_secs(60),
            reason: "verified prod cache hotfix".into(),
            ticket: "INC-2026-REDIS".into(),
            reauth_token: ReauthToken::new("verified-reauth"),
        })
        .unwrap();

    let set_ok = exec_redis_with_stores(
        "main",
        &reg,
        &creds,
        &caps,
        RedisExecRequest {
            session_id: prod.session_id.clone(),
            owner_id: "tab-redis".into(),
            command_line: "SET audit:test \"hello world\"".into(),
            write_capability: Some(cap.token_id.clone()),
        },
    )
    .await
    .expect("PROD Redis SET with valid WriteCapability should succeed");
    assert_eq!(set_ok.output, "OK");

    caps.revoke(&prod.session_id, ConnectionGeneration(prod.generation));
    let revoked_err = exec_redis_with_stores(
        "main",
        &reg,
        &creds,
        &caps,
        RedisExecRequest {
            session_id: prod.session_id,
            owner_id: "tab-redis".into(),
            command_line: "DEL audit:test".into(),
            write_capability: Some(cap.token_id),
        },
    )
    .await
    .unwrap_err();
    assert_eq!(revoked_err.code, ErrorCode::Forbidden);
}

#[tokio::test]
async fn redis_live_resp2_auth_scan_crud_and_prod_guard_when_host_set() {
    let Ok(host) = std::env::var("RIVET_TEST_REDIS_HOST") else {
        eprintln!(
            "[SKIPPED] RIVET_TEST_REDIS_HOST is not set; skipping live Redis RESP2 integration test."
        );
        return;
    };
    let port: u16 = std::env::var("RIVET_TEST_REDIS_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(6379);
    let password = std::env::var("RIVET_TEST_REDIS_PASSWORD").ok();

    let reg = RedisWorkbenchRegistry::new();
    let creds = InMemoryCredentialStore::new();
    let caps = InMemoryCapabilityStore::new();

    // 1. Live DEV connection with AUTH over real RESP2 TCP
    let dev = connect_redis_with_stores(
        &reg,
        &creds,
        RedisConnectRequest {
            name: "Live Redis DEV".into(),
            host: host.clone(),
            port,
            db: 1,
            environment: Environment::Dev,
            password: password.clone(),
            read_only: false,
            sandbox: false,
        },
    )
    .await
    .expect("connect live Redis DEV over RESP2");

    // Seed 7 keys and verify SET / GET / cursor SCAN / DEL round-trip
    let prefix = format!("rivet:live:{}", uuid::Uuid::new_v4().simple());
    for i in 1..=7 {
        let key = format!("{prefix}:k{i:02}");
        let set_res = exec_redis_with_stores(
            "main",
            &reg,
            &creds,
            &caps,
            RedisExecRequest {
                session_id: dev.session_id.clone(),
                owner_id: "tab-live-redis".into(),
                command_line: format!("SET {key} \"val-{i}\" EX 300"),
                write_capability: None,
            },
        )
        .await
        .expect("live Redis SET");
        assert_eq!(set_res.output, "OK");
    }

    let get_res = exec_redis_with_stores(
        "main",
        &reg,
        &creds,
        &caps,
        RedisExecRequest {
            session_id: dev.session_id.clone(),
            owner_id: "tab-live-redis".into(),
            command_line: format!("GET {prefix}:k03"),
            write_capability: None,
        },
    )
    .await
    .expect("live Redis GET");
    assert_eq!(get_res.output, "val-3");

    let mut cursor = "0".to_string();
    let mut found = HashSet::new();
    for _ in 0..20 {
        let page = scan_redis_with_stores(
            &reg,
            &creds,
            RedisScanRequest {
                session_id: dev.session_id.clone(),
                cursor: cursor.clone(),
                pattern: format!("{prefix}:*"),
                count: 3,
            },
        )
        .await
        .expect("live Redis SCAN");
        for item in page.items {
            found.insert(item.key);
        }
        cursor = page.next_cursor;
        if cursor == "0" {
            break;
        }
    }
    assert_eq!(
        found.len(),
        7,
        "live Redis SCAN must discover all 7 seeded keys"
    );

    // 2. Live PROD connection enforces read_only + blocks KEYS * and unauthorized SET
    let prod = connect_redis_with_stores(
        &reg,
        &creds,
        RedisConnectRequest {
            name: "Live Redis PROD".into(),
            host,
            port,
            db: 1,
            environment: Environment::Prod,
            password,
            read_only: false,
            sandbox: false,
        },
    )
    .await
    .expect("connect live Redis PROD");
    assert!(prod.read_only);

    let keys_blocked = exec_redis_with_stores(
        "main",
        &reg,
        &creds,
        &caps,
        RedisExecRequest {
            session_id: prod.session_id.clone(),
            owner_id: "tab-live-redis".into(),
            command_line: "KEYS *".into(),
            write_capability: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(keys_blocked.code, ErrorCode::Forbidden);

    let write_blocked = exec_redis_with_stores(
        "main",
        &reg,
        &creds,
        &caps,
        RedisExecRequest {
            session_id: prod.session_id,
            owner_id: "tab-live-redis".into(),
            command_line: format!("SET {prefix}:prod_blocked nope EX 300"),
            write_capability: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(write_blocked.code, ErrorCode::Forbidden);

    // Cleanup seeded keys
    for i in 1..=7 {
        let deleted = exec_redis_with_stores(
            "main",
            &reg,
            &creds,
            &caps,
            RedisExecRequest {
                session_id: dev.session_id.clone(),
                owner_id: "tab-live-redis".into(),
                command_line: format!("DEL {prefix}:k{i:02}"),
                write_capability: None,
            },
        )
        .await
        .expect("delete only this run's Redis keys");
        assert_eq!(deleted.output, "(integer) 1");
    }
}
