//! Hold server replies without closing the socket or inspecting the wire protocol.
use super::*;
use rivet_db_lib::api::protocol_v1::ErrorCode;
use rivet_db_lib::commands::transaction::{
    SqlTransactionManager, SqlTxBaseRequest, SqlTxExecRequest,
};
use rivet_db_lib::security::audit::{AuditStatus, InMemoryAuditSink};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{watch, Notify};
use tokio::time::{sleep, timeout};

const WINDOW: Duration = Duration::from_secs(35);
type Condition = Arc<dyn Fn() -> bool + Send + Sync>;
#[derive(Clone)]
pub(super) struct Gate {
    condition: watch::Sender<Option<Condition>>,
    blocked: Arc<Notify>,
    step: Arc<Notify>,
}
impl Default for Gate {
    fn default() -> Self {
        Self {
            condition: watch::channel(None).0,
            blocked: Arc::new(Notify::new()),
            step: Arc::new(Notify::new()),
        }
    }
}
impl Gate {
    pub(super) fn hold(&self, condition: impl Fn() -> bool + Send + Sync + 'static) {
        self.condition.send_replace(Some(Arc::new(condition)));
    }
    pub(super) fn release(&self) {
        self.condition.send_replace(None);
    }
    pub(super) fn pass_one(&self) {
        self.step.notify_one();
    }
    pub(super) async fn wait(&self) {
        timeout(Duration::from_secs(10), self.blocked.notified())
            .await
            .expect("no reply reached gate");
    }
    pub(super) async fn forward(
        &self,
        client: &mut TcpStream,
        server: &mut TcpStream,
    ) -> std::io::Result<()> {
        let (mut from_client, mut to_client) = client.split();
        let (mut from_server, mut to_server) = server.split();
        let mut gate = self.condition.subscribe();
        let downstream = async {
            let mut buf = [0u8; 16384];
            loop {
                let n = from_server.read(&mut buf).await?;
                if n == 0 {
                    return Ok(());
                }
                while gate
                    .borrow_and_update()
                    .as_ref()
                    .is_some_and(|check| check())
                {
                    self.blocked.notify_one();
                    tokio::select! {
                        changed = gate.changed() => if changed.is_err() { return Ok(()); },
                        _ = self.step.notified() => break,
                    }
                }
                to_client.write_all(&buf[..n]).await?;
            }
        };
        tokio::select! {
            r=tokio::io::copy(&mut from_client,&mut to_server)=>r.map(|_|()),
            r=downstream=>r,
        }
    }
}

pub(super) async fn lost_reply(engine: EngineKind, table: &str, db: &mut Observer) {
    let (relay, client) = routed(engine).await;
    let manager = Arc::new(SqlTransactionManager::new());
    let audit = Arc::new(InMemoryAuditSink::new());
    let caps = InMemoryCapabilityStore::new();
    let base = SqlTxBaseRequest {
        conn_id: client.lease.conn_id.clone(),
        generation: client.lease.generation.0,
        owner_id: "ack".into(),
        write_capability: None,
    };
    manager
        .begin("main", &client.registry, &caps, base.clone())
        .await
        .unwrap();
    let result = manager
        .exec_in_tx(
            "main",
            &client.registry,
            &caps,
            &DefaultMaskingPolicy::new(),
            audit.clone(),
            SqlTxExecRequest {
                conn_id: base.conn_id.clone(),
                generation: base.generation,
                owner_id: base.owner_id.clone(),
                sql: format!("INSERT INTO {table} VALUES (1,'committed')"),
                write_capability: None,
                confirmed_target_name: None,
                row_limit: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(result.rows_affected, 1);
    assert_eq!(db.count(table).await, 0);
    // PG probes with SELECT 1 first. Only suppress replies after the transaction
    // manager has removed the session for final COMMIT (both engines).
    let state = manager.clone();
    relay
        .gate
        .hold(move || state.list_active_transactions(None).is_empty());
    let commit = manager.commit(&client.registry, base);
    tokio::pin!(commit);
    tokio::select! {r=&mut commit=>panic!("commit returned before fault: {r:?}"),_=relay.gate.wait()=>{}}
    assert_eq!(
        db.count(table).await,
        1,
        "independent observer must see COMMIT before severing the return path"
    );
    let start = Instant::now();
    let early = timeout(WINDOW, &mut commit).await;
    let waited = start.elapsed();
    relay.online(false).await;
    let timed_out_before_cut = early.is_ok();
    let response = match early {
        Ok(r) => r,
        Err(_) => timeout(Duration::from_secs(5), &mut commit).await.unwrap(),
    };
    let err = response.unwrap_err();
    relay.gate.release();
    relay.online(true).await;
    assert_eq!(db.count(table).await, 1);
    assert!(manager.list_active_transactions(None).is_empty());
    assert_eq!(audit.records().len(), 1);
    assert_eq!(audit.records()[0].status, AuditStatus::Pending);
    assert_eq!(
        client
            .export(
                format!("SELECT id FROM {table}"),
                &Uuid::new_v4().to_string()
            )
            .await
            .unwrap()
            .rows_written,
        1
    );
    eprintln!("DRILL {engine:?} committed_before_cut=1 after_reconnect=1 audit=pending waiting_ms={} error={:?} {}",waited.as_millis(),err.code,err.message);
    assert!(timed_out_before_cut && waited <= Duration::from_secs(16));
    assert_eq!(err.code, ErrorCode::CommitOutcomeUnknown);
    let details = err.details.unwrap();
    assert_eq!(details["phase"], "commit");
    assert_eq!(details["outcome"], "unknown");
    assert_eq!(details["retryable"], false);
    assert_eq!(details["generation"], client.lease.generation.0);
    assert_eq!(details["auditIds"][0], result.audit_id.unwrap());
    assert!(!err.message.to_ascii_lowercase().contains("commit failed"));
    assert!(!details.to_string().contains(table));
}
#[tokio::test]
#[ignore = "live PostgreSQL commit result uncertainty"]
async fn postgres_lost_reply() {
    with_table(EngineKind::Postgres, Scenario::LostReply).await;
}
#[tokio::test]
#[ignore = "live MySQL commit result uncertainty"]
async fn mysql_lost_reply() {
    with_table(EngineKind::Mysql, Scenario::LostReply).await;
}

#[derive(Clone, Copy)]
enum Stall {
    Cancel,
    Idle,
    Progress,
}

async fn stalled_export(engine: EngineKind, mode: Stall) {
    let (relay, client) = routed(engine).await;
    let path = client.dir.path().join("data.csv");
    fs::write(&path, b"prior").unwrap();
    let sql = match engine {
        EngineKind::Postgres => {
            "SELECT n,repeat('r',4096) AS payload FROM generate_series(1,10000) AS n".to_string()
        }
        EngineKind::Mysql => {
            let digits="(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)";
            format!("SELECT a.d AS n, repeat('r',4096) AS payload FROM {digits} a CROSS JOIN {digits} b CROSS JOIN {digits} c CROSS JOIN {digits} d")
        }
        _ => unreachable!(),
    };
    let id = Uuid::new_v4().to_string();
    let export = client.export(sql, &id);
    tokio::pin!(export);
    let pause = async {
        while !fs::read_dir(client.dir.path())
            .unwrap()
            .flatten()
            .any(|f| f.metadata().is_ok_and(|m| m.len() >= 262144))
        {
            sleep(Duration::from_millis(2)).await;
        }
        relay.gate.hold(|| true);
        relay.gate.wait().await;
    };
    tokio::select! {r=&mut export=>panic!("export did not reach stall: {r:?}"),r=timeout(Duration::from_secs(15),pause)=>r.unwrap()}
    let start = Instant::now();
    if matches!(mode, Stall::Idle) {
        let err = timeout(WINDOW, &mut export).await.unwrap().unwrap_err();
        assert_eq!(err.code, ErrorCode::OperationTimeout);
        assert_eq!(err.details.unwrap()["phase"], "idle");
        assert!((29..=31).contains(&start.elapsed().as_secs()));
        assert!(client.tasks.list_active(None).is_empty());
        assert_eq!(fs::read(&path).unwrap(), b"prior");
        assert_eq!(fs::read_dir(client.dir.path()).unwrap().count(), 1);
        relay.gate.release();
        verify_capacity(&client).await;
        eprintln!(
            "DRILL {engine:?} idle timeout after {:?} pool=4/4",
            start.elapsed()
        );
        return;
    }
    if matches!(mode, Stall::Progress) {
        for _ in 0..3 {
            assert!(timeout(Duration::from_secs(11), &mut export).await.is_err());
            relay.gate.pass_one();
            tokio::select! {r=&mut export=>panic!("export stopped during progress: {r:?}"),_=relay.gate.wait()=>{}}
        }
        relay.gate.release();
        let result = timeout(Duration::from_secs(20), &mut export)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.rows_written, 10000);
        assert_eq!(
            BufReader::new(fs::File::open(&path).unwrap())
                .lines()
                .count(),
            10001
        );
        assert!(!result.cancelled && start.elapsed() > Duration::from_secs(30));
        eprintln!(
            "DRILL {engine:?} active export {:?} 10000 rows",
            start.elapsed()
        );
        return;
    }
    let mut early = timeout(Duration::from_secs(20), &mut export).await.ok();
    let requested = client.tasks.cancel(&id);
    let cancel_at = Instant::now();
    if early.is_none() {
        early = timeout(WINDOW.saturating_sub(start.elapsed()), &mut export)
            .await
            .ok();
    }
    let cancel_elapsed = cancel_at.elapsed();
    let waiting = early.is_none();
    let registered = client.tasks.list_active(None).len();
    relay.gate.release();
    let result = match early {
        Some(r) => r,
        None => timeout(Duration::from_secs(10), &mut export).await.unwrap(),
    };
    eprintln!("DRILL {engine:?} stall_ms={} cancel_requested={requested} waiting_at_release={waiting} registered_at_release={registered} cancel_ms={} result={result:?}",start.elapsed().as_millis(),cancel_at.elapsed().as_millis());
    assert!(requested && result.unwrap().cancelled);
    assert!(
        cancel_elapsed <= Duration::from_secs(1),
        "cancel took {cancel_elapsed:?}"
    );
    assert_eq!(fs::read(&path).unwrap(), b"prior");
    assert_eq!(fs::read_dir(client.dir.path()).unwrap().count(), 1);
    assert!(client.tasks.list_active(None).is_empty());
    assert_eq!(
        client
            .export("SELECT 42 AS id".into(), &Uuid::new_v4().to_string())
            .await
            .unwrap()
            .rows_written,
        1
    );
    verify_capacity(&client).await;
    eprintln!("DRILL {engine:?} old_file_preserved=true temp_removed=true new_export=ok");
    assert!(
        !waiting && registered == 0,
        "export still active 15s after cancellation; requires a server reply to stop"
    );
}
#[tokio::test]
#[ignore = "live PostgreSQL: hold response while cancelling"]
async fn postgres_stall() {
    stalled_export(EngineKind::Postgres, Stall::Cancel).await;
}
#[tokio::test]
#[ignore = "live MySQL: hold response while cancelling"]
async fn mysql_stall() {
    stalled_export(EngineKind::Mysql, Stall::Cancel).await;
}

#[tokio::test]
#[ignore = "live Redis: suspend replies during connection initialization"]
async fn redis_stall() {
    use rivet_db_lib::drivers::redis::run_live_redis_resp2;
    let auth = std::env::var("RIVET_TEST_REDIS_PASSWORD").unwrap();
    let relay = Relay::start(
        std::env::var("RIVET_TEST_REDIS_HOST").unwrap(),
        std::env::var("RIVET_TEST_REDIS_PORT")
            .unwrap()
            .parse()
            .unwrap(),
    )
    .await;
    let run = |args: Vec<String>| {
        let auth = &auth;
        async move {
            run_live_redis_resp2("127.0.0.1", relay.port, 1, Some(auth), &args)
                .await
                .map(|r| r.format_display())
        }
    };
    let key = format!("rivet:drill:{}", Uuid::new_v4().simple());
    assert_eq!(
        run(vec![
            "SET".into(),
            key.clone(),
            "0".into(),
            "EX".into(),
            "120".into()
        ])
        .await
        .unwrap(),
        "OK"
    );
    for (phase, pass, increment) in [
        ("auth", 0, false),
        ("select", 1, false),
        ("command", 2, false),
        ("command", 2, true),
    ] {
        let args = if increment {
            vec!["INCR".into(), key.clone()]
        } else {
            vec!["PING".into()]
        };
        relay.gate.hold(|| true);
        let operation = run(args);
        tokio::pin!(operation);
        let start = Instant::now();
        for i in 0..=pass {
            tokio::select! {r=&mut operation=>panic!("Redis returned before {phase}: {r:?}"),_=relay.gate.wait()=>{}}
            if i < pass {
                // Consume part of the shared initialization budget before SELECT.
                if phase == "select" {
                    sleep(Duration::from_millis(1500)).await;
                }
                relay.gate.pass_one();
            }
        }
        let result = timeout(WINDOW, &mut operation).await;
        let elapsed = start.elapsed();
        relay.gate.release();
        let err = result.expect("Redis waiting after 35s").unwrap_err();
        assert_eq!(err.code, ErrorCode::OperationTimeout);
        let details = err.details.as_ref().unwrap();
        assert_eq!(details["phase"], phase);
        assert_eq!(details["retryable"], false);
        assert!(!format!("{err:?}").contains(&auth));
        assert!(elapsed <= Duration::from_secs(9), "{phase}: {elapsed:?}");
        assert_eq!(run(vec!["PING".into()]).await.unwrap(), "PONG");
        let count = run(vec!["GET".into(), key.clone()]).await.unwrap();
        assert_eq!(count, if increment { "1" } else { "0" });
        eprintln!(
            "DRILL Redis {phase} increment={increment} elapsed_ms={} recovered=true count={count}",
            elapsed.as_millis()
        );
    }
    assert_eq!(run(vec!["DEL".into(), key]).await.unwrap(), "(integer) 1");
}

async fn verify_capacity(client: &Client) {
    let driver = client.registry.driver_for_lease(&client.lease).unwrap();
    async fn all<DB: sqlx::Database>(pool: sqlx::Pool<DB>) {
        use sqlx::Connection;
        let mut held = Vec::new();
        for _ in 0..4 {
            let mut conn = pool.acquire().await.unwrap();
            conn.ping().await.unwrap();
            held.push(conn);
        }
    }
    timeout(Duration::from_secs(5), async {
        match driver.as_ref() {
            EngineDriver::Postgres(pg) => all(pg.query_pool(&client.lease.conn_id).unwrap()).await,
            EngineDriver::Mysql(my) => all(my.query_pool(&client.lease.conn_id).unwrap()).await,
            _ => unreachable!(),
        }
    })
    .await
    .expect("all four pool slots should be usable");
}

pub(super) async fn pre_row(engine: EngineKind) {
    let (relay, client) = routed(engine).await;
    let path = client.dir.path().join("data.csv");
    fs::write(&path, b"prior").unwrap();
    let driver = client.registry.driver_for_lease(&client.lease).unwrap();
    let (relay, client, path) = (&relay, &client, &path);
    let cancel = |queued: bool, first_row: bool| async move {
        let id = Uuid::new_v4().to_string();
        let root = client.dir.path().to_owned();
        if !queued {
            relay.gate.hold(move || {
                !first_row
                    || fs::read_dir(&root)
                        .unwrap()
                        .flatten()
                        .any(|f| f.path().extension().is_some_and(|ext| ext == "tmp"))
            });
        }
        let export = client.export("SELECT 42 AS id".into(), &id);
        tokio::pin!(export);
        if queued {
            assert!(timeout(Duration::from_millis(100), &mut export)
                .await
                .is_err());
        } else {
            tokio::select! { r=&mut export=>panic!("export stopped before gate: {r:?}"), _=relay.gate.wait()=>{} }
        }
        let start = Instant::now();
        assert!(client.tasks.cancel(&id));
        let result = timeout(Duration::from_secs(1), &mut export)
            .await
            .unwrap()
            .unwrap();
        assert!(result.cancelled && result.rows_written == 0);
        assert!(client.tasks.list_active(None).is_empty());
        assert_eq!(fs::read_dir(client.dir.path()).unwrap().count(), 1);
        assert_eq!(fs::read(path).unwrap(), b"prior");
        relay.gate.release();
        eprintln!(
            "DRILL {engine:?} queued={queued} first_row={first_row} cancel={:?}",
            start.elapsed()
        );
    };
    macro_rules! saturate {
        ($driver:expr) => {{
            let pool = $driver.query_pool(&client.lease.conn_id).unwrap();
            let mut holds = vec![];
            for _ in 0..4 {
                holds.push(pool.acquire().await.unwrap());
            }
            cancel(true, false).await;
        }};
    }
    match driver.as_ref() {
        EngineDriver::Postgres(pg) => saturate!(pg),
        EngineDriver::Mysql(my) => saturate!(my),
        _ => unreachable!(),
    }
    cancel(false, false).await;
    cancel(false, true).await;
    verify_capacity(client).await;
}

pub(super) async fn idle_and_progress(engine: EngineKind) {
    tokio::join!(
        stalled_export(engine, Stall::Idle),
        stalled_export(engine, Stall::Progress)
    );
}
