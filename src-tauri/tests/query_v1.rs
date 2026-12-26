use rivet_db_lib::api::protocol_v1::{
    ErrorCode, PageMode, PageRequest, QueryRequest, QueryStreamEventV1, QueryV1AckRequest,
    QueryV1CancelRequest, QueryV1Sink, ValueEnvelopeV2, QUERY_PROTOCOL_VERSION,
};
use rivet_db_lib::protocol::{
    CallerContext, CancelState, TerminalStatus, MAX_CHUNK_BYTES, MAX_IN_FLIGHT, MAX_ROWS_PER_CHUNK,
    SNOWFLAKE_BASE, SPIKE_DATASET_ROWS,
};
use rivet_db_lib::sqlite::ensure_spike_dataset;
use rivet_db_lib::tasks::{AclPolicy, TaskManager};
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

const EXPECTED_AMOUNT_SUM: i128 = 5_000_050_000;

fn temp_db_path(label: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!(
        "rivet_query_v1_{label}_{}.db",
        uuid::Uuid::new_v4()
    ));
    p
}

fn main_caller(owner: &str, gen: u64) -> CallerContext {
    CallerContext {
        window_label: "main".into(),
        webview_label: "main".into(),
        origin: "http://tauri.localhost".into(),
        conn_generation: gen,
        owner_id: owner.into(),
    }
}

fn default_query_req(conn_id: &str, owner: &str, gen: u64, sql: &str) -> QueryRequest {
    QueryRequest {
        protocol_version: QUERY_PROTOCOL_VERSION,
        conn_id: conn_id.into(),
        generation: gen,
        owner_id: owner.into(),
        sql: sql.into(),
        page: PageRequest {
            mode: PageMode::Keyset,
            limit: SPIKE_DATASET_ROWS as u32,
            cursor: None,
        },
        read_only: true,
        ack_timeout_ms: Some(15_000),
        max_rows_per_chunk: Some(MAX_ROWS_PER_CHUNK),
    }
}

struct MpscQueryV1Sink {
    tx: Mutex<mpsc::Sender<QueryStreamEventV1>>,
}

impl QueryV1Sink for MpscQueryV1Sink {
    fn send(&self, event: QueryStreamEventV1) -> Result<(), String> {
        self.tx
            .lock()
            .unwrap()
            .send(event)
            .map_err(|e| e.to_string())
    }
}

#[test]
fn query_v1_streams_100k_rows_exact_sum_and_chunk_bounds() {
    let db_path = temp_db_path("100k");
    ensure_spike_dataset(&db_path, SPIKE_DATASET_ROWS).expect("dataset fixture");
    let mgr = Arc::new(TaskManager::new(db_path.clone(), AclPolicy::default()));

    let (tx, rx) = mpsc::channel::<QueryStreamEventV1>();
    let sink = Arc::new(MpscQueryV1Sink { tx: Mutex::new(tx) });
    let caller = main_caller("tab-v1-100k", 1);

    let start = mgr
        .start_query_v1(
            caller.clone(),
            default_query_req(
                "sqlite-default",
                "tab-v1-100k",
                1,
                "SELECT id, snowflake_id, amount_val, payload FROM spike_records ORDER BY id",
            ),
            sink,
        )
        .expect("start_query_v1 should succeed");

    assert_eq!(start.protocol_version, QUERY_PROTOCOL_VERSION);
    assert_eq!(start.conn_id, "sqlite-default");
    assert_eq!(start.max_in_flight, MAX_IN_FLIGHT);
    assert_eq!(start.max_rows_per_chunk, MAX_ROWS_PER_CHUNK);
    assert_eq!(start.max_chunk_bytes, MAX_CHUNK_BYTES);

    let mut expected_seq = 0u64;
    let mut row_count = 0u64;
    let mut sum: i128 = 0;
    let mut terminals = 0usize;

    while let Ok(ev) = rx.recv_timeout(Duration::from_secs(20)) {
        match ev {
            QueryStreamEventV1::Chunk {
                protocol_version,
                task_id,
                conn_id,
                conn_generation,
                seq,
                rows,
                byte_size,
                ..
            } => {
                assert_eq!(protocol_version, QUERY_PROTOCOL_VERSION);
                assert_eq!(task_id, start.task_id);
                assert_eq!(conn_id, "sqlite-default");
                assert_eq!(conn_generation, 1);
                assert_eq!(seq, expected_seq, "chunks must be contiguous");
                assert!(rows.len() <= MAX_ROWS_PER_CHUNK);
                assert!(byte_size <= MAX_CHUNK_BYTES);

                for row in &rows {
                    row_count += 1;
                    let expected_sf = (SNOWFLAKE_BASE + row_count as i64).to_string();
                    match &row[1] {
                        ValueEnvelopeV2::Int64 { text, signed } => {
                            assert!(*signed);
                            assert_eq!(text, &expected_sf, "19-digit snowflake must match");
                        }
                        other => panic!("expected Int64 snowflake, got {other:?}"),
                    }
                    match &row[2] {
                        ValueEnvelopeV2::Int64 { text, .. } => {
                            sum += text.parse::<i128>().unwrap();
                        }
                        other => panic!("expected Int64 amount_val, got {other:?}"),
                    }
                }

                let ack = mgr
                    .ack_query_v1(
                        caller.clone(),
                        QueryV1AckRequest {
                            protocol_version: QUERY_PROTOCOL_VERSION,
                            task_id: start.task_id.clone(),
                            conn_id: "sqlite-default".into(),
                            generation: 1,
                            owner_id: "tab-v1-100k".into(),
                            ack_seq: seq,
                        },
                    )
                    .expect("valid ack_query_v1 should succeed");
                assert_eq!(ack.protocol_version, QUERY_PROTOCOL_VERSION);
                assert_eq!(ack.accepted_seq, seq);
                assert!(ack.in_flight <= MAX_IN_FLIGHT);
                expected_seq += 1;
            }
            QueryStreamEventV1::Terminal {
                protocol_version,
                status,
                total_rows,
                total_chunks,
                ..
            } => {
                terminals += 1;
                assert_eq!(protocol_version, QUERY_PROTOCOL_VERSION);
                assert_eq!(status, TerminalStatus::Completed);
                assert_eq!(total_rows, SPIKE_DATASET_ROWS as u64);
                assert_eq!(total_chunks, expected_seq);
                break;
            }
        }
    }

    assert_eq!(terminals, 1, "must emit exactly one terminal event");
    assert_eq!(row_count, SPIKE_DATASET_ROWS as u64);
    assert_eq!(sum, EXPECTED_AMOUNT_SUM);
    assert!(mgr.wait_until_idle(Duration::from_secs(5)));
    let _ = std::fs::remove_file(&db_path);
}

#[test]
fn query_v1_backpressure_10s_pause_rejects_invalid_acks_and_version() {
    let db_path = temp_db_path("bp10s");
    ensure_spike_dataset(&db_path, SPIKE_DATASET_ROWS).expect("dataset fixture");
    let mgr = Arc::new(TaskManager::new(db_path.clone(), AclPolicy::default()));

    // Reject unsupported protocolVersion
    let bad_ver_sink = Arc::new(MpscQueryV1Sink {
        tx: Mutex::new(mpsc::channel().0),
    });
    let mut bad_req = default_query_req("sqlite-default", "tab-ver", 1, "SELECT 1");
    bad_req.protocol_version = 2;
    let err = mgr
        .start_query_v1(main_caller("tab-ver", 1), bad_req, bad_ver_sink)
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidRequest);

    // Reject stale generation
    let stale_sink = Arc::new(MpscQueryV1Sink {
        tx: Mutex::new(mpsc::channel().0),
    });
    let err = mgr
        .start_query_v1(
            main_caller("tab-stale", 99),
            default_query_req("sqlite-default", "tab-stale", 99, "SELECT 1"),
            stale_sink,
        )
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::StaleGeneration);

    // Start real 100k stream and pause ACK for 10 seconds
    let (tx, rx) = mpsc::channel::<QueryStreamEventV1>();
    let sink = Arc::new(MpscQueryV1Sink { tx: Mutex::new(tx) });
    let caller = main_caller("tab-bp", 1);

    let mut req = default_query_req(
        "sqlite-default",
        "tab-bp",
        1,
        "SELECT id, snowflake_id, amount_val, payload FROM spike_records ORDER BY id",
    );
    req.ack_timeout_ms = Some(30_000);

    let start = mgr
        .start_query_v1(caller.clone(), req, sink)
        .expect("start_query_v1");

    // Wait for initial 4 in-flight chunks
    for expected in 0..MAX_IN_FLIGHT {
        match rx
            .recv_timeout(Duration::from_secs(5))
            .expect("initial chunk")
        {
            QueryStreamEventV1::Chunk { seq, .. } => assert_eq!(seq, expected),
            other => panic!("unexpected event before backpressure window full: {other:?}"),
        }
    }

    // Give worker brief moment to block on credit gate
    thread::sleep(Duration::from_millis(120));
    let rows_before = mgr.task_rows_read(&start.task_id).unwrap();
    let in_flight_before = mgr.task_in_flight(&start.task_id).unwrap();
    assert_eq!(in_flight_before, MAX_IN_FLIGHT);

    // Reject ahead/forged ACK
    let ahead = mgr
        .ack_query_v1(
            caller.clone(),
            QueryV1AckRequest {
                protocol_version: QUERY_PROTOCOL_VERSION,
                task_id: start.task_id.clone(),
                conn_id: "sqlite-default".into(),
                generation: 1,
                owner_id: "tab-bp".into(),
                ack_seq: 99,
            },
        )
        .unwrap_err();
    assert_eq!(ahead.code, ErrorCode::InvalidAck);

    // Reject wrong owner
    let wrong_owner = mgr
        .ack_query_v1(
            main_caller("tab-other", 1),
            QueryV1AckRequest {
                protocol_version: QUERY_PROTOCOL_VERSION,
                task_id: start.task_id.clone(),
                conn_id: "sqlite-default".into(),
                generation: 1,
                owner_id: "tab-other".into(),
                ack_seq: 0,
            },
        )
        .unwrap_err();
    assert_eq!(wrong_owner.code, ErrorCode::Forbidden);

    // Reject wrong conn_id
    let wrong_conn = mgr
        .ack_query_v1(
            caller.clone(),
            QueryV1AckRequest {
                protocol_version: QUERY_PROTOCOL_VERSION,
                task_id: start.task_id.clone(),
                conn_id: "other-conn".into(),
                generation: 1,
                owner_id: "tab-bp".into(),
                ack_seq: 0,
            },
        )
        .unwrap_err();
    assert_eq!(wrong_conn.code, ErrorCode::Forbidden);

    // Pause ACK for 10 full seconds — rows_read MUST remain completely flat
    thread::sleep(Duration::from_secs(10));
    let rows_after = mgr.task_rows_read(&start.task_id).unwrap();
    assert_eq!(
        rows_before, rows_after,
        "rows_read must stay flat during 10s ACK pause"
    );
    assert!(
        rx.try_recv().is_err(),
        "no chunk may be sent while in_flight == MAX_IN_FLIGHT"
    );

    // Ack seq 0, then verify duplicate seq 0 is rejected without increasing credits
    let ok0 = mgr
        .ack_query_v1(
            caller.clone(),
            QueryV1AckRequest {
                protocol_version: QUERY_PROTOCOL_VERSION,
                task_id: start.task_id.clone(),
                conn_id: "sqlite-default".into(),
                generation: 1,
                owner_id: "tab-bp".into(),
                ack_seq: 0,
            },
        )
        .expect("ack 0");
    assert_eq!(ok0.accepted_seq, 0);

    let dup0 = mgr
        .ack_query_v1(
            caller.clone(),
            QueryV1AckRequest {
                protocol_version: QUERY_PROTOCOL_VERSION,
                task_id: start.task_id.clone(),
                conn_id: "sqlite-default".into(),
                generation: 1,
                owner_id: "tab-bp".into(),
                ack_seq: 0,
            },
        )
        .unwrap_err();
    assert_eq!(dup0.code, ErrorCode::InvalidAck);

    // Cancel cleanly and verify single terminal + worker cleanup
    let cancel_ack = mgr
        .cancel_query_v1(
            caller,
            QueryV1CancelRequest {
                protocol_version: QUERY_PROTOCOL_VERSION,
                task_id: start.task_id.clone(),
                conn_id: "sqlite-default".into(),
                generation: 1,
                owner_id: "tab-bp".into(),
                reason: Some("done with backpressure test".into()),
            },
        )
        .expect("cancel_query_v1");
    assert_eq!(cancel_ack.state, CancelState::Signaled);

    let mut terminal_count = 0usize;
    let mut final_status = None;
    while let Ok(ev) = rx.recv_timeout(Duration::from_secs(5)) {
        if let QueryStreamEventV1::Terminal { status, .. } = ev {
            terminal_count += 1;
            final_status = Some(status);
        }
    }
    assert_eq!(terminal_count, 1);
    assert_eq!(final_status, Some(TerminalStatus::Cancelled));
    assert!(mgr.wait_until_idle(Duration::from_secs(5)));
    let _ = std::fs::remove_file(&db_path);
}

#[test]
fn query_v1_cancel_window_destroy_single_terminal_and_precision_unknown() {
    let db_path = temp_db_path("cancel_real");
    {
        let conn = rusqlite::Connection::open(&db_path).expect("open temp sqlite");
        conn.execute_batch(
            "CREATE TABLE probes (id INTEGER PRIMARY KEY, approx REAL, exact_txt TEXT);
             INSERT INTO probes VALUES (1, 12345.6789, '99999999999999999999.999999999999999999');",
        )
        .expect("seed probes");
    }

    let mgr = Arc::new(TaskManager::new(db_path.clone(), AclPolicy::default()));

    // 1. Verify SQLite REAL emits ValueEnvelopeV2::Float64 { precision_unknown: true }
    let (tx, rx) = mpsc::channel::<QueryStreamEventV1>();
    let sink = Arc::new(MpscQueryV1Sink { tx: Mutex::new(tx) });
    let caller = main_caller("tab-probe", 1);
    let probe_start = mgr
        .start_query_v1(
            caller.clone(),
            default_query_req(
                "sqlite-probe",
                "tab-probe",
                1,
                "SELECT id, approx, exact_txt FROM probes",
            ),
            sink,
        )
        .expect("start probe");

    let mut saw_real_unknown = false;
    while let Ok(ev) = rx.recv_timeout(Duration::from_secs(5)) {
        match ev {
            QueryStreamEventV1::Chunk { rows, .. } => {
                assert_eq!(rows.len(), 1);
                match &rows[0][1] {
                    ValueEnvelopeV2::Float64 {
                        precision_unknown, ..
                    } => {
                        assert!(
                            *precision_unknown,
                            "SQLite REAL must emit precision_unknown = true"
                        );
                        saw_real_unknown = true;
                    }
                    other => panic!("expected Float64 with precision_unknown, got {other:?}"),
                }
            }
            QueryStreamEventV1::Terminal { status, .. } => {
                assert_eq!(status, TerminalStatus::Completed);
                break;
            }
        }
    }
    assert!(saw_real_unknown);
    assert!(mgr.wait_until_idle(Duration::from_secs(5)));

    // Calling cancel on already completed query_v1 task returns AlreadyTerminal
    let late_cancel = mgr
        .cancel_query_v1(
            caller,
            QueryV1CancelRequest {
                protocol_version: QUERY_PROTOCOL_VERSION,
                task_id: probe_start.task_id,
                conn_id: "sqlite-probe".into(),
                generation: 1,
                owner_id: "tab-probe".into(),
                reason: None,
            },
        )
        .expect("cancel completed task should be idempotent");
    assert_eq!(late_cancel.state, CancelState::AlreadyTerminal);

    // 2. Verify window destroy cancels active heavy recursive CTE query_v1 cleanly
    let (tx2, rx2) = mpsc::channel::<QueryStreamEventV1>();
    let sink2 = Arc::new(MpscQueryV1Sink {
        tx: Mutex::new(tx2),
    });
    let _heavy = mgr
        .start_query_v1(
            main_caller("tab-heavy", 1),
            default_query_req(
                "sqlite-probe",
                "tab-heavy",
                1,
                "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 50000000) SELECT COUNT(*) FROM cnt",
            ),
            sink2,
        )
        .expect("start heavy query_v1");

    thread::sleep(Duration::from_millis(80));
    let cancelled = mgr.cancel_window_tasks("main");
    assert_eq!(cancelled, 1);

    let mut term_count = 0usize;
    while let Ok(ev) = rx2.recv_timeout(Duration::from_secs(5)) {
        if let QueryStreamEventV1::Terminal { status, .. } = ev {
            term_count += 1;
            assert_eq!(status, TerminalStatus::Cancelled);
        }
    }
    assert_eq!(term_count, 1, "window destroy must emit single terminal");
    assert!(mgr.wait_until_idle(Duration::from_secs(5)));
    let _ = std::fs::remove_file(&db_path);
}

#[tokio::test]
async fn query_v1_routes_through_engine_driver_sqlite_registry_and_honors_generation_revoke() {
    use rivet_db_lib::drivers::lease::{ConnectionRegistry, GenerationReason};
    use rivet_db_lib::drivers::sqlite::SqliteDriver;
    use rivet_db_lib::drivers::{DriverConnectionConfig, EngineDriver, EngineKind, RivetDriver};

    let fallback_path = temp_db_path("fallback_unused");
    {
        let _ = rusqlite::Connection::open(&fallback_path).expect("fallback sqlite");
    }
    let user_db_path = temp_db_path("user_real_sqlite");
    {
        let conn = rusqlite::Connection::open(&user_db_path).expect("open user sqlite");
        conn.execute_batch(
            "CREATE TABLE ledger (
                id INTEGER PRIMARY KEY,
                snowflake_id INTEGER NOT NULL,
                approx_rate REAL NOT NULL,
                note TEXT NOT NULL
            );
            INSERT INTO ledger VALUES (1, 1871549203847192576, 0.125, 'settled');",
        )
        .expect("seed user sqlite");
    }

    let sqlite_driver = SqliteDriver::new();
    let cfg = DriverConnectionConfig {
        conn_id: "sqlite-user-db".into(),
        engine: EngineKind::Sqlite,
        host: None,
        port: None,
        database: user_db_path.to_string_lossy().into_owned(),
        username: None,
        credential_ref: None,
        ephemeral_uri: None,
        read_only: true,
        ..Default::default()
    };
    let driver_lease = sqlite_driver
        .connect(cfg.clone())
        .await
        .expect("sqlite driver connect");
    let ping = sqlite_driver
        .ping(driver_lease.clone())
        .await
        .expect("sqlite ping");
    assert!(ping.server_version.starts_with("SQLite "));

    let snap = sqlite_driver
        .schema_snapshot(driver_lease)
        .await
        .expect("sqlite schema_snapshot");
    assert_eq!(snap.tables.len(), 1);
    assert_eq!(snap.tables[0].name, "ledger");
    assert!(snap.schema_hash.starts_with("sqlite-1t-"));

    let mgr = Arc::new(TaskManager::new(
        fallback_path.clone(),
        AclPolicy::default(),
    ));
    let registry = Arc::new(ConnectionRegistry::new());
    {
        let mgr_ref = Arc::clone(&mgr);
        registry.on_revoke(Arc::new(move |conn_id, gen, reason| {
            mgr_ref.cancel_connection_tasks(
                conn_id,
                gen.0,
                &format!("connection revoked: {reason:?}"),
            );
        }));
    }
    let reg_lease = registry
        .register(cfg, Arc::new(EngineDriver::Sqlite(sqlite_driver)))
        .expect("register sqlite engine driver");
    assert_eq!(reg_lease.generation.0, 1);

    // 1. SQL Guard blocks write SQL on registered connection
    let blocked_sink = Arc::new(MpscQueryV1Sink {
        tx: Mutex::new(mpsc::channel().0),
    });
    let write_err = mgr
        .start_query_v1_with_registry(
            &registry,
            main_caller("tab-ledger", 1),
            default_query_req("sqlite-user-db", "tab-ledger", 1, "DELETE FROM ledger"),
            blocked_sink,
        )
        .unwrap_err();
    assert_eq!(write_err.code, ErrorCode::SqlWriteBlocked);

    // 2. Read query streams from user_db_path (NOT fallback_path) and flags REAL precision_unknown
    let (tx, rx) = mpsc::channel::<QueryStreamEventV1>();
    let sink = Arc::new(MpscQueryV1Sink { tx: Mutex::new(tx) });
    let started = mgr
        .start_query_v1_with_registry(
            &registry,
            main_caller("tab-ledger", 1),
            default_query_req(
                "sqlite-user-db",
                "tab-ledger",
                1,
                "SELECT id, snowflake_id, approx_rate, note FROM ledger",
            ),
            sink,
        )
        .expect("start_query_v1_with_registry");
    assert_eq!(started.conn_id, "sqlite-user-db");
    assert_eq!(started.generation, 1);

    let mut verified_row = false;
    while let Ok(ev) = rx.recv_timeout(Duration::from_secs(5)) {
        match ev {
            QueryStreamEventV1::Chunk { rows, .. } => {
                assert_eq!(rows.len(), 1);
                assert_eq!(
                    rows[0][1],
                    ValueEnvelopeV2::Int64 {
                        text: "1871549203847192576".into(),
                        signed: true,
                    }
                );
                assert!(matches!(
                    &rows[0][2],
                    ValueEnvelopeV2::Float64 {
                        precision_unknown: true,
                        ..
                    }
                ));
                verified_row = true;
            }
            QueryStreamEventV1::Terminal { status, .. } => {
                assert_eq!(status, TerminalStatus::Completed);
                break;
            }
        }
    }
    assert!(verified_row);
    assert!(mgr.wait_until_idle(Duration::from_secs(5)));

    // 3. Reconnect (bump generation 1 -> 2) cancels active SQLite worker via InterruptHandle
    let (tx2, rx2) = mpsc::channel::<QueryStreamEventV1>();
    let sink2 = Arc::new(MpscQueryV1Sink {
        tx: Mutex::new(tx2),
    });
    let _running = mgr
        .start_query_v1_with_registry(
            &registry,
            main_caller("tab-heavy", 1),
            default_query_req(
                "sqlite-user-db",
                "tab-heavy",
                1,
                "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 50000000) SELECT COUNT(*) FROM cnt",
            ),
            sink2,
        )
        .expect("start heavy query on registered sqlite");

    thread::sleep(Duration::from_millis(80));
    let new_gen = registry
        .bump_generation("sqlite-user-db", GenerationReason::Reconnect)
        .expect("bump generation");
    assert_eq!(new_gen.0, 2);

    let mut term_count = 0usize;
    while let Ok(ev) = rx2.recv_timeout(Duration::from_secs(5)) {
        if let QueryStreamEventV1::Terminal { status, .. } = ev {
            term_count += 1;
            assert_eq!(status, TerminalStatus::Cancelled);
        }
    }
    assert_eq!(term_count, 1);
    assert!(mgr.wait_until_idle(Duration::from_secs(5)));

    // 4. Stale generation (1) is rejected; new generation (2) succeeds
    let stale_sink = Arc::new(MpscQueryV1Sink {
        tx: Mutex::new(mpsc::channel().0),
    });
    let stale_err = mgr
        .start_query_v1_with_registry(
            &registry,
            main_caller("tab-ledger", 1),
            default_query_req(
                "sqlite-user-db",
                "tab-ledger",
                1,
                "SELECT COUNT(*) FROM ledger",
            ),
            stale_sink,
        )
        .unwrap_err();
    assert_eq!(stale_err.code, ErrorCode::StaleGeneration);

    let (tx3, rx3) = mpsc::channel::<QueryStreamEventV1>();
    let sink3 = Arc::new(MpscQueryV1Sink {
        tx: Mutex::new(tx3),
    });
    let ok_gen2 = mgr
        .start_query_v1_with_registry(
            &registry,
            main_caller("tab-ledger", 2),
            default_query_req(
                "sqlite-user-db",
                "tab-ledger",
                2,
                "SELECT COUNT(*) FROM ledger",
            ),
            sink3,
        )
        .expect("generation 2 query should succeed");
    assert_eq!(ok_gen2.generation, 2);
    while let Ok(ev) = rx3.recv_timeout(Duration::from_secs(5)) {
        if let QueryStreamEventV1::Terminal { status, .. } = ev {
            assert_eq!(status, TerminalStatus::Completed);
            break;
        }
    }
    assert!(mgr.wait_until_idle(Duration::from_secs(5)));

    let _ = std::fs::remove_file(&fallback_path);
    let _ = std::fs::remove_file(&user_db_path);
}

#[tokio::test]
async fn query_v1_enforces_page_limit_masks_pii_and_rejects_unregistered_conn_id() {
    use rivet_db_lib::drivers::lease::ConnectionRegistry;
    use rivet_db_lib::drivers::sqlite::SqliteDriver;
    use rivet_db_lib::drivers::{DriverConnectionConfig, EngineDriver, EngineKind, RivetDriver};

    let db_path = temp_db_path("limit_mask");
    {
        let conn = rusqlite::Connection::open(&db_path).expect("open sqlite");
        conn.execute_batch(
            "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
             INSERT INTO users VALUES (1, 'ops.admin@acme.cn');
             INSERT INTO users VALUES (2, 'vip.buyer@acme.cn');
             INSERT INTO users VALUES (3, 'ceo.secret@acme.cn');",
        )
        .expect("seed users");
    }

    let mgr = Arc::new(TaskManager::new(db_path.clone(), AclPolicy::default()));
    let registry = Arc::new(ConnectionRegistry::new());

    // 1. Unregistered conn_id MUST fail closed with CONNECTION_CLOSED (never fall back to fallback db!)
    let unreg_err = mgr
        .start_query_v1_with_registry(
            &registry,
            main_caller("tab-unreg", 1),
            default_query_req("pg-prod-unregistered", "tab-unreg", 1, "SELECT 1"),
            Arc::new(MpscQueryV1Sink {
                tx: Mutex::new(mpsc::channel().0),
            }),
        )
        .unwrap_err();
    assert_eq!(unreg_err.code, ErrorCode::ConnectionClosed);

    // 2. Register real SQLite connection and verify `page.limit = 1` + PII masking on `email`
    let driver = SqliteDriver::new();
    let cfg = DriverConnectionConfig {
        conn_id: "sq-users".into(),
        engine: EngineKind::Sqlite,
        host: None,
        port: None,
        database: db_path.to_string_lossy().into_owned(),
        username: None,
        credential_ref: None,
        ephemeral_uri: None,
        read_only: true,
        ..Default::default()
    };
    driver.connect(cfg.clone()).await.unwrap();
    registry
        .register(cfg, Arc::new(EngineDriver::Sqlite(driver)))
        .unwrap();

    let (tx, rx) = mpsc::channel::<QueryStreamEventV1>();
    let mut req = default_query_req(
        "sq-users",
        "tab-limit",
        1,
        "SELECT id, email FROM users ORDER BY id",
    );
    req.page.limit = 1;
    mgr.start_query_v1_with_registry(
        &registry,
        main_caller("tab-limit", 1),
        req,
        Arc::new(MpscQueryV1Sink { tx: Mutex::new(tx) }),
    )
    .expect("start limited masked query");

    let mut received_rows = Vec::new();
    while let Ok(ev) = rx.recv_timeout(Duration::from_secs(5)) {
        match ev {
            QueryStreamEventV1::Chunk { rows, .. } => received_rows.extend(rows),
            QueryStreamEventV1::Terminal {
                status, total_rows, ..
            } => {
                assert_eq!(status, TerminalStatus::Completed);
                assert_eq!(total_rows, 1, "page.limit=1 MUST return exactly 1 row!");
                break;
            }
        }
    }
    assert_eq!(received_rows.len(), 1);
    match &received_rows[0][1] {
        ValueEnvelopeV2::Text { text } => {
            assert!(
                !text.contains("ops.admin@acme.cn"),
                "query_v1 stream MUST mask PII email before chunk serialization, got: {text}"
            );
            assert!(text.contains("***@acme.cn"));
        }
        other => panic!("expected masked Text email, got {other:?}"),
    }

    assert!(mgr.wait_until_idle(Duration::from_secs(5)));
    let _ = std::fs::remove_file(&db_path);
}
