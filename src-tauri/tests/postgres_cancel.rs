use rivet_db_lib::api::protocol_v1::{ApiError, ErrorCode};
use rivet_db_lib::drivers::cancel::{
    compute_pg_backend_fingerprint, verify_pg_cancel_target, CancelResult, CancelStatus,
    PgBackendTarget, PgObservedBackend,
};
use rivet_db_lib::drivers::error::DriverError;
use rivet_db_lib::drivers::postgres::PostgresDriver;
use rivet_db_lib::drivers::{
    ConnectionGeneration, ConnectionLease, DriverConnectionConfig, EngineKind, RivetDriver,
};
use std::time::Duration;

#[test]
fn pg_cancel_verification_rejects_wrong_pid_other_user_wrong_fingerprint_and_no_privilege() {
    let fp = compute_pg_backend_fingerprint("orders", "app_ro", "2026-12-25 00:00:00+00");
    let target = PgBackendTarget {
        task_id: "task-pg-99".into(),
        pid: 12345,
        database: "orders".into(),
        username: "app_ro".into(),
        fingerprint: fp.clone(),
    };

    // 1. Valid matching backend owned by caller_user with signal privilege -> Ok(true)
    let valid_obs = PgObservedBackend {
        pid: 12345,
        database: "orders".into(),
        username: "app_ro".into(),
        fingerprint: fp.clone(),
        can_signal: true,
        state: Some("active".into()),
    };
    assert!(verify_pg_cancel_target(&target, Some(&valid_obs), "app_ro").unwrap());

    // 2. Missing row in pg_stat_activity -> Ok(false) (already terminated)
    assert!(!verify_pg_cancel_target(&target, None, "app_ro").unwrap());

    // 3. Invalid PID (<= 0) -> CANCEL_SIGNAL_FAILED
    let mut bad_pid = target.clone();
    bad_pid.pid = 0;
    let err = verify_pg_cancel_target(&bad_pid, Some(&valid_obs), "app_ro").unwrap_err();
    assert_eq!(ApiError::from(err).code, ErrorCode::CancelSignalFailed);

    // 4. Another user's session -> CANCEL_SIGNAL_FAILED (must NEVER cancel other user)
    let mut other_user = valid_obs.clone();
    other_user.username = "dba_admin".into();
    let err = verify_pg_cancel_target(&target, Some(&other_user), "app_ro").unwrap_err();
    assert_eq!(ApiError::from(err).code, ErrorCode::CancelSignalFailed);

    // 5. Wrong database -> CANCEL_SIGNAL_FAILED
    let mut other_db = valid_obs.clone();
    other_db.database = "billing".into();
    let err = verify_pg_cancel_target(&target, Some(&other_db), "app_ro").unwrap_err();
    assert_eq!(ApiError::from(err).code, ErrorCode::CancelSignalFailed);

    // 6. Fingerprint mismatch (e.g. PID recycled after PG restart) -> CANCEL_SIGNAL_FAILED
    let mut recycled = valid_obs.clone();
    recycled.fingerprint =
        compute_pg_backend_fingerprint("orders", "app_ro", "2026-12-26 12:00:00+00");
    let err = verify_pg_cancel_target(&target, Some(&recycled), "app_ro").unwrap_err();
    assert_eq!(ApiError::from(err).code, ErrorCode::CancelSignalFailed);

    // 7. Missing pg_signal_backend / privilege -> CANCEL_SIGNAL_FAILED
    let mut no_priv = valid_obs.clone();
    no_priv.can_signal = false;
    let err = verify_pg_cancel_target(&target, Some(&no_priv), "app_ro").unwrap_err();
    assert_eq!(ApiError::from(err).code, ErrorCode::CancelSignalFailed);

    // 8. CancelResult clearly separates Signaled vs ConfirmedTerminated vs AlreadyTerminal
    let sig = CancelResult::signaled("t1", None);
    assert_eq!(sig.status, CancelStatus::Signaled);
    assert!(sig.signaled && !sig.confirmed_terminated && !sig.already_terminal);

    let conf = CancelResult::confirmed_terminated("t1", None);
    assert_eq!(conf.status, CancelStatus::ConfirmedTerminated);
    assert!(conf.signaled && conf.confirmed_terminated && !conf.already_terminal);

    let term = CancelResult::already_terminal("t1", None);
    assert_eq!(term.status, CancelStatus::AlreadyTerminal);
    assert!(!term.signaled && term.confirmed_terminated && term.already_terminal);
}

#[tokio::test]
async fn pg_cancel_rejects_closed_lease_and_runs_live_cancel_when_url_provided() {
    let driver = PostgresDriver::new();
    let fake_target = PgBackendTarget {
        task_id: "t-closed".into(),
        pid: 100,
        database: "postgres".into(),
        username: "postgres".into(),
        fingerprint: "pgfp:0000".into(),
    };
    let closed_err = driver
        .cancel_backend(
            &ConnectionLease {
                conn_id: "pg-not-open".into(),
                generation: ConnectionGeneration(1),
            },
            &fake_target,
        )
        .await
        .unwrap_err();
    assert!(matches!(closed_err, DriverError::ConnectionClosed(_)));

    let Ok(pg_url) = std::env::var("RIVET_TEST_PG_URL") else {
        eprintln!(
            "[SKIPPED] RIVET_TEST_PG_URL is not set; skipping live PostgreSQL pg_cancel_backend test."
        );
        return;
    };

    let lease = driver
        .connect(DriverConnectionConfig {
            conn_id: "pg-cancel-live".into(),
            engine: EngineKind::Postgres,
            host: None,
            port: None,
            database: "postgres".into(),
            username: None,
            credential_ref: None,
            ephemeral_uri: Some(pg_url),
            read_only: true,
                ..Default::default()
        })
        .await
        .expect("connect live PG");

    let (_ql, target) = driver
        .inspect_query_lease(&lease, "task-sleep-1")
        .await
        .expect("inspect query lease");

    // Verify schema_snapshot returns stable hash on live DB
    let snap = driver
        .schema_snapshot(lease.clone())
        .await
        .expect("schema snapshot");
    assert!(snap.schema_hash.starts_with("postgres-"));

    // Real active long-running query (`pg_sleep(5)`) cancelled mid-flight on same pinned physical session!
    let driver = std::sync::Arc::new(driver);
    let session = driver
        .begin_query_session(&lease, "task-active-pg-sleep")
        .await
        .expect("begin pinned PG session");
    let active_target = session.cancel_target().clone();
    let t0 = std::time::Instant::now();
    let query_handle = tokio::spawn(async move {
        session
            .execute_readonly_stream("SELECT pg_sleep(5)", |_cols, _cells| Ok(()))
            .await
    });

    // Give the query a short window to enter active sleep on the server, then signal pg_cancel_backend
    tokio::time::sleep(Duration::from_millis(120)).await;
    let res = driver
        .cancel_backend(&lease, &active_target)
        .await
        .expect("cancel_backend on active pg_sleep");
    assert!(matches!(
        res.status,
        CancelStatus::Signaled | CancelStatus::AlreadyTerminal
    ));

    let query_res = query_handle.await.expect("join query task");
    assert!(
        query_res.is_err(),
        "active pg_sleep(5) MUST be aborted by pg_cancel_backend"
    );
    assert!(
        t0.elapsed() < Duration::from_secs(3),
        "pg_sleep(5) must abort well before 5s, elapsed={:?}",
        t0.elapsed()
    );

    let confirmed = driver
        .confirm_backend_terminated(&lease, &active_target, Duration::from_secs(2))
        .await
        .expect("confirm termination");
    assert!(confirmed.confirmed_terminated);

    // Pool remains reusable and healthy after active query cancel & rollback
    let (cols, rows) = driver
        .execute_readonly_query(&lease, "SELECT 42::bigint AS answer")
        .await
        .expect("readonly query after cancel");
    assert_eq!(cols, vec!["answer".to_string()]);
    assert_eq!(rows.len(), 1);

    let ping = driver.ping(lease.clone()).await.expect("ping after cancel");
    assert!(ping
        .server_version
        .to_ascii_lowercase()
        .contains("postgres"));
    driver.disconnect(lease).await.expect("disconnect");
    let _ = target;
}
