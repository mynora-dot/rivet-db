//! Opt-in only. Run serially against disposable test databases, never business data.
use rivet_db_lib::api::protocol_v1::ApiError;
use rivet_db_lib::api::transfer::{ExportFormat, ExportMaskMode, ExportRequest, ExportResult};
use rivet_db_lib::commands::transfer::{export_with_stores, TransferTaskRegistry};
use rivet_db_lib::drivers::lease::ConnectionRegistry;
use rivet_db_lib::drivers::mysql::MysqlDriver;
use rivet_db_lib::drivers::postgres::PostgresDriver;
use rivet_db_lib::drivers::{ConnectionLease, DriverConnectionConfig, EngineDriver, EngineKind};
use rivet_db_lib::security::capability::InMemoryCapabilityStore;
use rivet_db_lib::security::masking::DefaultMaskingPolicy;
use rivet_db_lib::security::sql_guard::QualifiedName;
use rivet_db_lib::storage::meta::Environment;
use rivet_db_lib::storage::paths::{ScopedFilePurpose, ScopedFileRegistry};
use std::fs;
use std::io::{BufRead, BufReader};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use url::Url;
use uuid::Uuid;

#[path = "reliability/integrity.rs"]
mod integrity;
#[path = "reliability/load.rs"]
mod load;
#[path = "reliability/silence.rs"]
mod silence;
#[path = "reliability/writes.rs"]
mod writes;

fn database_url(engine: EngineKind) -> Url {
    let var = match engine {
        EngineKind::Postgres => "RIVET_TEST_PG_URL",
        EngineKind::Mysql => "RIVET_TEST_MYSQL_URL",
        _ => unreachable!(),
    };
    let url = Url::parse(&std::env::var(var).expect(var)).unwrap();
    assert_eq!(
        url.path(),
        "/rivet_test",
        "requires the disposable rivet_test database"
    );
    url
}

struct Client {
    registry: ConnectionRegistry,
    lease: ConnectionLease,
    tasks: TransferTaskRegistry,
    dir: TempDir,
}
impl Client {
    async fn connect(engine: EngineKind, url: Url) -> Self {
        let cfg = DriverConnectionConfig {
            conn_id: "drill".into(),
            engine,
            database: "rivet_test".into(),
            ephemeral_uri: Some(url.into()),
            read_only: false,
            ..Default::default()
        };
        let driver = Arc::new(match engine {
            EngineKind::Postgres => EngineDriver::Postgres(PostgresDriver::new()),
            EngineKind::Mysql => EngineDriver::Mysql(MysqlDriver::new()),
            _ => unreachable!(),
        });
        driver.as_driver().connect(cfg.clone()).await.unwrap();
        let registry = ConnectionRegistry::new();
        let lease = registry
            .register_with_environment(cfg, Environment::Dev, driver)
            .unwrap();
        Self {
            registry,
            lease,
            tasks: TransferTaskRegistry::new(),
            dir: tempfile::tempdir().unwrap(),
        }
    }
    async fn export(&self, sql: String, id: &str) -> Result<ExportResult, ApiError> {
        self.export_to(sql, id, "data.csv").await
    }
    async fn export_to(&self, sql: String, id: &str, name: &str) -> Result<ExportResult, ApiError> {
        let files = ScopedFileRegistry::new();
        let root = self.dir.path();
        let handle = files
            .register_for_purpose_under(root, name.as_ref(), ScopedFilePurpose::ExportDestination)
            .unwrap();
        export_with_stores(
            "main".into(),
            &self.registry,
            Arc::new(InMemoryCapabilityStore::new()),
            Arc::new(DefaultMaskingPolicy::new()),
            &files,
            root.into(),
            &self.tasks,
            ExportRequest {
                task_id: Some(id.into()),
                conn_id: self.lease.conn_id.clone(),
                generation: self.lease.generation.0,
                owner_id: "drill".into(),
                table: QualifiedName {
                    schema: None,
                    name: "drill".into(),
                },
                sql: Some(sql),
                destination_handle: handle,
                format: ExportFormat::Csv,
                mask_mode: ExportMaskMode::Masked,
                write_capability: None,
                include_utf8_bom: false,
                csv_null_token: "NULL".into(),
            },
        )
        .await
    }
}

// Independent observer: never route fixture setup, verification or cleanup through the fault injector.
enum Observer {
    Pg(sqlx::PgConnection),
    My(sqlx::MySqlConnection),
}
impl Observer {
    async fn open(engine: EngineKind) -> Self {
        use sqlx::Connection;
        let url = database_url(engine);
        match engine {
            EngineKind::Postgres => {
                Self::Pg(sqlx::PgConnection::connect(url.as_str()).await.unwrap())
            }
            EngineKind::Mysql => {
                Self::My(sqlx::MySqlConnection::connect(url.as_str()).await.unwrap())
            }
            _ => unreachable!(),
        }
    }
    async fn execute(&mut self, sql: &str) -> u64 {
        use sqlx::Executor;
        match self {
            Self::Pg(c) => c.execute(sql).await.unwrap().rows_affected(),
            Self::My(c) => c.execute(sql).await.unwrap().rows_affected(),
        }
    }
    async fn count(&mut self, table: &str) -> i64 {
        let sql = format!("SELECT COUNT(*) FROM {table}");
        match self {
            Self::Pg(c) => sqlx::query_scalar(&sql).fetch_one(c).await.unwrap(),
            Self::My(c) => sqlx::query_scalar(&sql).fetch_one(c).await.unwrap(),
        }
    }
}

enum Scenario {
    Integrity,
    Million,
    Disconnect,
    Restore,
    LostReply,
    Explicit,
    Write(writes::Path),
    Load(load::Kind),
}

async fn with_table(engine: EngineKind, scenario: Scenario) {
    use futures_util::FutureExt;
    let mut db = Observer::open(engine).await;
    let table = format!("rv_drill_{}", Uuid::new_v4().simple());
    let suffix = if engine == EngineKind::Mysql {
        " ENGINE=InnoDB"
    } else {
        ""
    };
    let version: String = match &mut db {
        Observer::Pg(c) => sqlx::query_scalar("SHOW server_version")
            .fetch_one(c)
            .await
            .unwrap(),
        Observer::My(c) => sqlx::query_scalar("SELECT VERSION()")
            .fetch_one(c)
            .await
            .unwrap(),
    };
    eprintln!("DRILL {engine:?} server={version} fixture={table}");
    let columns = match &scenario {
        Scenario::Load(kind) => kind.columns(engine),
        _ => "payload VARCHAR(96) NOT NULL".to_string(),
    };
    db.execute(&format!(
        "CREATE TABLE {table} (id BIGINT PRIMARY KEY, {columns}){suffix}"
    ))
    .await;
    let run = async {
        match scenario {
            Scenario::Integrity => integrity::remote(engine, &table, &mut db).await,
            Scenario::Million => million(engine, &table, &mut db).await,
            Scenario::Disconnect => disconnect_transaction(engine, &table, &mut db).await,
            Scenario::Restore => restore(engine, &table, &mut db).await,
            Scenario::Explicit => writes::explicit(engine, &table, &mut db).await,
            Scenario::Write(path) => writes::exercise(engine, &table, &mut db, path).await,
            Scenario::LostReply => silence::lost_reply(engine, &table, &mut db).await,
            Scenario::Load(kind) => kind.run(engine, &table, &mut db).await,
        }
    };
    let outcome = std::panic::AssertUnwindSafe(run).catch_unwind().await;
    db.execute(&format!("DROP TABLE {table}")).await;
    eprintln!("DRILL {engine:?} fixture removed");
    if let Err(e) = outcome {
        std::panic::resume_unwind(e);
    }
}

async fn million(engine: EngineKind, table: &str, db: &mut Observer) {
    let start = Instant::now();
    let numbers = match engine {
        EngineKind::Postgres => "SELECT generate_series(1,1000000) AS n".into(),
        EngineKind::Mysql => {
            let digits="(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)";
            format!("SELECT 1+a.d+10*b.d+100*c.d+1000*d.d+10000*e.d+100000*f.d AS n FROM {digits} a CROSS JOIN {digits} b CROSS JOIN {digits} c CROSS JOIN {digits} d CROSS JOIN {digits} e CROSS JOIN {digits} f")
        }
        _ => unreachable!(),
    };
    let inserted=db.execute(&format!("INSERT INTO {table} SELECT n, CONCAT('row-',n,'-',REPEAT('x',64)) FROM ({numbers}) nums ORDER BY n")).await;
    assert_eq!(inserted, 1_000_000);
    assert_eq!(db.count(table).await, 1_000_000);
    eprintln!(
        "DRILL {engine:?} seed_and_count_ms={}",
        start.elapsed().as_millis()
    );
    let client = Client::connect(engine, database_url(engine)).await;
    let sql = format!("SELECT id,payload FROM {table} ORDER BY id");
    let start = Instant::now();
    let result = tokio::time::timeout(
        Duration::from_secs(300),
        client.export(sql.clone(), &Uuid::new_v4().to_string()),
    )
    .await
    .unwrap()
    .unwrap();
    let elapsed = start.elapsed();
    assert!(!result.cancelled);
    assert_eq!(result.rows_written, 1_000_000);
    let file = fs::File::open(client.dir.path().join("data.csv")).unwrap();
    assert_eq!(file.metadata().unwrap().len(), result.bytes_written);
    let mut lines = BufReader::new(file).lines();
    assert_eq!(lines.next().unwrap().unwrap(), "id,payload");
    let tail = "x".repeat(64);
    for i in 1..=1_000_000 {
        assert_eq!(
            lines.next().unwrap().unwrap(),
            format!("{i},row-{i}-{tail}")
        );
    }
    assert!(lines.next().is_none());
    assert!(client.tasks.list_active(None).is_empty());
    eprintln!(
        "DRILL {engine:?} export_ms={} rows_per_sec={:.0} verified={} bytes={}",
        elapsed.as_millis(),
        1e6 / elapsed.as_secs_f64(),
        result.rows_written,
        result.bytes_written
    );
    interrupt_export(&client, sql.clone(), None).await;
    let (relay, routed_client) = routed(engine).await;
    interrupt_export(&routed_client, sql, Some(&relay)).await;
}

#[tokio::test]
#[ignore = "live PostgreSQL: writes one million rows to a disposable table"]
async fn postgres_million() {
    with_table(EngineKind::Postgres, Scenario::Million).await;
}
#[tokio::test]
#[ignore = "live MySQL: writes one million rows to a disposable table"]
async fn mysql_million() {
    with_table(EngineKind::Mysql, Scenario::Million).await;
}

// A private loopback relay. No changes to the host network or to database services.
struct Relay {
    port: u16,
    control: tokio::sync::mpsc::Sender<(bool, tokio::sync::oneshot::Sender<()>)>,
    gate: silence::Gate,
}
impl Relay {
    async fn start(host: String, port: u16) -> Self {
        use tokio::net::{TcpListener, TcpStream};
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let local_port = listener.local_addr().unwrap().port();
        let (control, mut commands) =
            tokio::sync::mpsc::channel::<(bool, tokio::sync::oneshot::Sender<()>)>(1);
        let gate = silence::Gate::default();
        let listener_gate = gate.clone();
        tokio::spawn(async move {
            let mut sockets = tokio::task::JoinSet::new();
            let mut online = true;
            loop {
                tokio::select! {
                    msg=commands.recv()=>{
                        let Some((next,done))=msg else {break};
                        online=next;
                        if !online {sockets.shutdown().await;}
                        let _=done.send(());
                    }
                    Ok((mut client,_))=listener.accept()=>{
                        if online {
                            let host=host.clone();
                            let gate=listener_gate.clone();
                            sockets.spawn(async move {
                                if let Ok(mut server)=TcpStream::connect((host.as_str(),port)).await {
                                    let _=gate.forward(&mut client,&mut server).await;
                                }
                            });
                        }
                    }
                    Some(_)=sockets.join_next(), if !sockets.is_empty()=>{}
                }
            }
        });
        Self {
            port: local_port,
            control,
            gate,
        }
    }
    async fn online(&self, next: bool) {
        let (done, rx) = tokio::sync::oneshot::channel();
        self.control.send((next, done)).await.unwrap();
        rx.await.unwrap();
    }
}

async fn interrupt_export(client: &Client, sql: String, relay: Option<&Relay>) {
    let path = client.dir.path().join("data.csv");
    fs::write(&path, b"previous file").unwrap();
    let id = Uuid::new_v4().to_string();
    let interrupt = async {
        loop {
            if fs::read_dir(client.dir.path()).unwrap().flatten().any(|f| {
                f.path().extension().is_some_and(|ext| ext == "tmp")
                    && f.metadata().is_ok_and(|m| m.len() >= 262144)
            }) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let start = Instant::now();
        if let Some(r) = relay {
            r.online(false).await;
        } else {
            assert!(client.tasks.cancel(&id));
        }
        start
    };
    let (result, start) = tokio::time::timeout(Duration::from_secs(30), async {
        tokio::join!(client.export(sql, &id), interrupt)
    })
    .await
    .expect("export did not progress or stop");
    let latency = start.elapsed();
    if let Some(r) = relay {
        assert!(result.is_err(), "broken stream must fail");
        r.online(true).await;
    } else {
        let result = result.unwrap();
        assert!(result.cancelled && result.rows_written > 0 && result.rows_written < 1_000_000);
    }
    assert!(client.tasks.list_active(None).is_empty());
    assert_eq!(fs::read_dir(client.dir.path()).unwrap().count(), 1);
    assert_eq!(fs::read(&path).unwrap(), b"previous file");
    let recovered = Instant::now();
    let check = client
        .export("SELECT 42 AS id".into(), &Uuid::new_v4().to_string())
        .await
        .unwrap();
    assert_eq!(check.rows_written, 1);
    assert_eq!(fs::read_to_string(path).unwrap(), "id\r\n42\r\n");
    eprintln!(
        "DRILL export={} stop_ms={:.2} retained_old_file=true recovery_ms={:.2}",
        if relay.is_some() {
            "disconnect"
        } else {
            "cancel"
        },
        latency.as_secs_f64() * 1000.,
        recovered.elapsed().as_secs_f64() * 1000.
    );
}

async fn routed(engine: EngineKind) -> (Relay, Client) {
    let mut url = database_url(engine);
    let relay = Relay::start(url.host_str().unwrap().to_owned(), url.port().unwrap()).await;
    url.set_host(Some("127.0.0.1")).unwrap();
    url.set_port(Some(relay.port)).unwrap();
    let client = Client::connect(engine, url).await;
    (relay, client)
}
async fn disconnect_transaction(engine: EngineKind, table: &str, db: &mut Observer) {
    use rivet_db_lib::commands::transaction::{
        SqlTransactionManager, SqlTxBaseRequest, SqlTxExecRequest, SqlTxRollbackRequest,
    };
    use rivet_db_lib::security::audit::{AuditStatus, InMemoryAuditSink};
    let (relay, client) = routed(engine).await;
    let tx = SqlTransactionManager::new();
    let caps = InMemoryCapabilityStore::new();
    let masking = DefaultMaskingPolicy::new();
    let audit = Arc::new(InMemoryAuditSink::new());
    let base = SqlTxBaseRequest {
        conn_id: client.lease.conn_id.clone(),
        generation: client.lease.generation.0,
        owner_id: "tx".into(),
        write_capability: None,
    };
    for attempt in 0..2 {
        tx.begin("main", &client.registry, &caps, base.clone())
            .await
            .unwrap();
        let write = tx
            .exec_in_tx(
                "main",
                &client.registry,
                &caps,
                &masking,
                audit.clone(),
                SqlTxExecRequest {
                    conn_id: base.conn_id.clone(),
                    generation: base.generation,
                    owner_id: base.owner_id.clone(),
                    sql: format!("INSERT INTO {table} (id,payload) VALUES (1,'attempt{attempt}')"),
                    write_capability: None,
                    confirmed_target_name: None,
                    row_limit: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(write.rows_affected, 1);
        assert_eq!(audit.records()[attempt].status, AuditStatus::Pending);
        if attempt == 0 {
            relay.online(false).await;
            let start = Instant::now();
            let result = tokio::time::timeout(
                Duration::from_secs(5),
                tx.commit(&client.registry, base.clone()),
            )
            .await
            .unwrap();
            assert!(result.is_err());
            if tx.status(&base.conn_id, base.generation, "tx").active {
                let _ = tx
                    .rollback(SqlTxRollbackRequest {
                        conn_id: base.conn_id.clone(),
                        generation: base.generation,
                        owner_id: base.owner_id.clone(),
                        savepoint: None,
                    })
                    .await;
            }
            assert!(tx.list_active_transactions(None).is_empty());
            assert_eq!(audit.records()[0].status, AuditStatus::Pending);
            assert_eq!(db.count(table).await, 0);
            eprintln!(
                "DRILL {engine:?} commit_interrupted_ms={:.2} visible_rows=0 audit=pending",
                start.elapsed().as_secs_f64() * 1000.
            );
            relay.online(true).await;
        } else {
            tx.commit(&client.registry, base.clone()).await.unwrap();
            assert_eq!(db.count(table).await, 1);
            assert_eq!(audit.records()[1].status, AuditStatus::Committed);
            eprintln!("DRILL {engine:?} same_primary_key_after_reconnect=committed visible_rows=1");
        }
    }
}
#[tokio::test]
#[ignore = "live PostgreSQL transaction interruption"]
async fn postgres_transaction_disconnect() {
    with_table(EngineKind::Postgres, Scenario::Disconnect).await;
}
#[tokio::test]
#[ignore = "live MySQL transaction interruption"]
async fn mysql_transaction_disconnect() {
    with_table(EngineKind::Mysql, Scenario::Disconnect).await;
}

#[tokio::test]
#[ignore = "live Redis: temporary key in DB 1"]
async fn redis_disconnect() {
    use rivet_db_lib::drivers::redis::run_live_redis_resp2;
    let host = std::env::var("RIVET_TEST_REDIS_HOST").unwrap();
    let port = std::env::var("RIVET_TEST_REDIS_PORT")
        .unwrap()
        .parse()
        .unwrap();
    let auth = std::env::var("RIVET_TEST_REDIS_PASSWORD").ok();
    let relay = Relay::start(host, port).await;
    let key = format!("rivet:drill:{}", Uuid::new_v4().simple());
    let password = auth.as_deref();
    let run = |cmd: Vec<String>| async move {
        run_live_redis_resp2("127.0.0.1", relay.port, 1, password, &cmd)
            .await
            .map(|v| v.format_display())
    };
    assert_eq!(
        run(vec![
            "SET".into(),
            key.clone(),
            "before".into(),
            "EX".into(),
            "120".into()
        ])
        .await
        .unwrap(),
        "OK"
    );
    relay.online(false).await;
    let start = Instant::now();
    assert!(
        tokio::time::timeout(Duration::from_secs(6), run(vec!["GET".into(), key.clone()]))
            .await
            .unwrap()
            .is_err()
    );
    let elapsed = start.elapsed();
    relay.online(true).await;
    let recovered = Instant::now();
    assert_eq!(
        run(vec!["GET".into(), key.clone()]).await.unwrap(),
        "before"
    );
    eprintln!(
        "DRILL Redis unavailable_ms={:.2} recovery_ms={:.2} value_retained=true",
        elapsed.as_secs_f64() * 1000.,
        recovered.elapsed().as_secs_f64() * 1000.
    );
    assert_eq!(run(vec!["DEL".into(), key]).await.unwrap(), "(integer) 1");
}

#[tokio::test]
#[ignore = "live PostgreSQL: failed restore and clean recovery"]
async fn postgres_restore() {
    with_table(EngineKind::Postgres, Scenario::Restore).await;
}
#[tokio::test]
#[ignore = "live MySQL: failed restore and clean recovery"]
async fn mysql_restore() {
    with_table(EngineKind::Mysql, Scenario::Restore).await;
}

async fn restore(engine: EngineKind, table: &str, db: &mut Observer) {
    use rivet_db_lib::commands::ops::{
        execute_logical_backup_with_stores, execute_restore_with_stores, BackupRequest,
        RestoreExecuteRequest,
    };
    use rivet_db_lib::security::audit::{AuditStatus, InMemoryAuditSink};
    let client = Client::connect(engine, database_url(engine)).await;
    let files = ScopedFileRegistry::new();
    let root = client.dir.path();
    let audit = InMemoryAuditSink::new();
    let caps = InMemoryCapabilityStore::new();
    let rows = (1..=128)
        .map(|i| format!("({i},'测试;第{i}行 O''Brien')"))
        .collect::<Vec<_>>()
        .join(",");
    assert_eq!(
        db.execute(&format!("INSERT INTO {table} VALUES {rows}"))
            .await,
        128
    );
    let handle = |name: &str, purpose| {
        files
            .register_for_purpose_under(root, name.as_ref(), purpose)
            .unwrap()
    };
    let backup = execute_logical_backup_with_stores(
        "main",
        &client.registry,
        &caps,
        &DefaultMaskingPolicy::new(),
        &audit,
        &files,
        &client.tasks,
        BackupRequest {
            task_id: None,
            conn_id: client.lease.conn_id.clone(),
            generation: client.lease.generation.0,
            owner_id: "drill".into(),
            destination_handle: handle("original.sql", ScopedFilePurpose::ExportDestination),
            tables: vec![table.into()],
            include_schema: false,
            include_data: true,
            drop_if_exists: false,
            mask_mode: ExportMaskMode::Masked,
            write_capability: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(backup.tables_backed_up, 1);
    assert_eq!(backup.rows_written, 128);
    let script = fs::read_to_string(root.join("original.sql")).unwrap();
    let mut lines = script.lines().collect::<Vec<_>>();
    let first = lines
        .iter()
        .position(|l| l.starts_with("INSERT INTO"))
        .unwrap();
    lines.insert(first + 64, lines[first]);
    fs::write(root.join("duplicate.sql"), lines.join("\n")).unwrap();
    assert_eq!(db.execute(&format!("DELETE FROM {table}")).await, 128);
    for filename in ["duplicate.sql", "original.sql"] {
        let start = Instant::now();
        let result = execute_restore_with_stores(
            "main",
            &client.registry,
            &caps,
            &audit,
            &files,
            &client.tasks,
            RestoreExecuteRequest {
                task_id: None,
                conn_id: client.lease.conn_id.clone(),
                generation: client.lease.generation.0,
                owner_id: "drill".into(),
                source_handle: handle(filename, ScopedFilePurpose::ImportSource),
                write_capability: None,
                confirmed_target_name: None,
            },
        )
        .await;
        let elapsed = start.elapsed();
        if filename == "duplicate.sql" {
            let err = result.unwrap_err();
            assert!(err.message.contains("statement #65"), "{err:?}");
            assert_eq!(db.count(table).await, 0);
            assert_eq!(audit.records().last().unwrap().status, AuditStatus::Failed);
            eprintln!("DRILL {engine:?} statement_65_failed remaining_rows=0");
        } else {
            assert_eq!(result.unwrap().rows_affected, 128);
            let sql = format!("SELECT id,payload FROM {table} ORDER BY id");
            let actual: Vec<(i64, String)> = match db {
                Observer::Pg(c) => sqlx::query_as(&sql).fetch_all(c).await.unwrap(),
                Observer::My(c) => sqlx::query_as(&sql).fetch_all(c).await.unwrap(),
            };
            let expected = (1..=128)
                .map(|i| (i, format!("测试;第{i}行 O'Brien")))
                .collect::<Vec<_>>();
            assert_eq!(actual, expected);
            assert_eq!(
                audit.records().last().unwrap().status,
                AuditStatus::Committed
            );
            eprintln!(
                "DRILL {engine:?} restore_ms={} verified=128",
                elapsed.as_millis()
            );
        }
        assert!(client.tasks.list_active(None).is_empty());
    }
}

#[tokio::test]
#[ignore = "live SQL: queue and pre-row cancellation"]
async fn export_wait_cancel() {
    for engine in [EngineKind::Postgres, EngineKind::Mysql] {
        silence::pre_row(engine).await;
    }
}

#[tokio::test]
#[ignore = "live SQL: idle deadline versus a healthy long transfer"]
async fn export_wait_idle() {
    tokio::join!(
        silence::idle_and_progress(EngineKind::Postgres),
        silence::idle_and_progress(EngineKind::Mysql)
    );
}
