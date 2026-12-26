use rivet_db_lib::api::protocol_v1::{ApiError, ErrorCode};
use rivet_db_lib::drivers::cancel::{
    compute_mysql_backend_fingerprint, verify_mysql_kill_target, CancelStatus,
    MysqlObservedProcess, MysqlProcessTarget,
};
use rivet_db_lib::drivers::error::DriverError;
use rivet_db_lib::drivers::mysql::MysqlDriver;
use rivet_db_lib::drivers::{
    ConnectionGeneration, ConnectionLease, DriverConnectionConfig, EngineKind, RivetDriver,
};
use std::time::Duration;

#[test]
fn mysql_kill_query_verification_rejects_bad_id_other_user_wrong_db_fingerprint_and_no_priv() {
    let fp = compute_mysql_backend_fingerprint("shop", "app_ro", "uuid-srv-001");
    let target = MysqlProcessTarget {
        task_id: "task-my-1".into(),
        processlist_id: 7788,
        database: "shop".into(),
        username: "app_ro".into(),
        fingerprint: fp.clone(),
    };

    let valid_obs = MysqlObservedProcess {
        id: 7788,
        user: "app_ro".into(),
        database: Some("shop".into()),
        command: "Query".into(),
        fingerprint: fp,
        can_kill: true,
    };

    // 1. Valid owned process -> Ok(true)
    assert!(verify_mysql_kill_target(&target, Some(&valid_obs), "app_ro").unwrap());

    // 2. Missing process -> Ok(false) (already terminated)
    assert!(!verify_mysql_kill_target(&target, None, "app_ro").unwrap());

    // 3. processlist_id == 0 -> CANCEL_SIGNAL_FAILED
    let mut bad_id = target.clone();
    bad_id.processlist_id = 0;
    let err = verify_mysql_kill_target(&bad_id, Some(&valid_obs), "app_ro").unwrap_err();
    assert_eq!(ApiError::from(err).code, ErrorCode::CancelSignalFailed);

    // 4. Another user's session -> CANCEL_SIGNAL_FAILED
    let mut other_user = valid_obs.clone();
    other_user.user = "root".into();
    let err = verify_mysql_kill_target(&target, Some(&other_user), "app_ro").unwrap_err();
    assert_eq!(ApiError::from(err).code, ErrorCode::CancelSignalFailed);

    // 5. Wrong database -> CANCEL_SIGNAL_FAILED
    let mut wrong_db = valid_obs.clone();
    wrong_db.database = Some("billing".into());
    let err = verify_mysql_kill_target(&target, Some(&wrong_db), "app_ro").unwrap_err();
    assert_eq!(ApiError::from(err).code, ErrorCode::CancelSignalFailed);

    // 6. Server UUID fingerprint mismatch -> CANCEL_SIGNAL_FAILED
    let mut wrong_fp = valid_obs.clone();
    wrong_fp.fingerprint = compute_mysql_backend_fingerprint("shop", "app_ro", "uuid-srv-999");
    let err = verify_mysql_kill_target(&target, Some(&wrong_fp), "app_ro").unwrap_err();
    assert_eq!(ApiError::from(err).code, ErrorCode::CancelSignalFailed);

    // 7. Missing kill privilege -> CANCEL_SIGNAL_FAILED
    let mut no_priv = valid_obs;
    no_priv.can_kill = false;
    let err = verify_mysql_kill_target(&target, Some(&no_priv), "app_ro").unwrap_err();
    assert_eq!(ApiError::from(err).code, ErrorCode::CancelSignalFailed);
}

#[tokio::test]
async fn mysql_kill_query_rejects_closed_lease_and_runs_live_when_url_set() {
    let driver = MysqlDriver::new();
    let target = MysqlProcessTarget {
        task_id: "t-closed".into(),
        processlist_id: 99,
        database: "shop".into(),
        username: "app_ro".into(),
        fingerprint: "myfp:0000".into(),
    };
    let err = driver
        .kill_query_backend(
            &ConnectionLease {
                conn_id: "mysql-closed".into(),
                generation: ConnectionGeneration(1),
            },
            &target,
        )
        .await
        .unwrap_err();
    assert!(matches!(err, DriverError::ConnectionClosed(_)));

    let Ok(mysql_url) = std::env::var("RIVET_TEST_MYSQL_URL") else {
        eprintln!(
            "[SKIPPED] RIVET_TEST_MYSQL_URL is not set; skipping live MySQL KILL QUERY test."
        );
        return;
    };

    let lease = driver
        .connect(DriverConnectionConfig {
            conn_id: "mysql-cancel-live".into(),
            engine: EngineKind::Mysql,
            host: None,
            port: None,
            database: "mysql".into(),
            username: None,
            credential_ref: None,
            ephemeral_uri: Some(mysql_url),
            read_only: true,
                ..Default::default()
        })
        .await
        .expect("connect live MySQL");

    // Real active long-running query (`SELECT SLEEP(5)`) cancelled mid-flight on same pinned physical session!
    let driver = std::sync::Arc::new(driver);
    let session = driver
        .begin_query_session(&lease, "task-active-mysql-sleep")
        .await
        .expect("begin pinned MySQL session");
    let live_target = session.cancel_target().clone();
    let t0 = std::time::Instant::now();
    let query_handle = tokio::spawn(async move {
        session
            .execute_readonly_stream("SELECT SLEEP(5) AS slept", |_cols, _cells| Ok(()))
            .await
    });

    tokio::time::sleep(Duration::from_millis(120)).await;
    let res = driver
        .kill_query_backend(&lease, &live_target)
        .await
        .expect("kill_query_backend on active SLEEP(5)");
    assert!(matches!(
        res.status,
        CancelStatus::Signaled | CancelStatus::AlreadyTerminal
    ));

    let _ = query_handle.await.expect("join mysql query task");
    assert!(
        t0.elapsed() < Duration::from_secs(3),
        "MySQL SLEEP(5) must abort well before 5s, elapsed={:?}",
        t0.elapsed()
    );

    let confirmed = driver
        .confirm_query_terminated(&lease, &live_target, Duration::from_secs(2))
        .await
        .expect("confirm termination");
    assert!(confirmed.confirmed_terminated);

    // Pool remains healthy and clean after active KILL QUERY + ROLLBACK/reset
    let (cols, rows) = driver
        .execute_readonly_query(&lease, "SELECT 42 AS answer")
        .await
        .expect("readonly query after KILL QUERY");
    assert_eq!(cols, vec!["answer".to_string()]);
    assert_eq!(rows.len(), 1);
    driver.ping(lease.clone()).await.expect("ping after kill");
    driver.disconnect(lease).await.expect("disconnect");
}
