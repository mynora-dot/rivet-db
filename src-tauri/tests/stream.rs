use rivet_db_lib::protocol::{
    CallerContext, StreamEvent, StreamSink, TaskAckRequest, TaskError, TaskStartRequest,
    TerminalStatus, ValueEnvelope, MAX_CHUNK_BYTES, MAX_IN_FLIGHT, MAX_ROWS_PER_CHUNK,
    SNOWFLAKE_BASE, SPIKE_DATASET_ROWS,
};
use rivet_db_lib::sqlite::ensure_spike_dataset;
use rivet_db_lib::tasks::{AclPolicy, TaskManager};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::Duration;
use tempfile::tempdir;

struct TestSink {
    tx: mpsc::Sender<StreamEvent>,
}

impl StreamSink for TestSink {
    fn send(&self, event: StreamEvent) -> Result<(), String> {
        self.tx.send(event).map_err(|e| e.to_string())
    }
}

fn valid_caller(owner: &str, conn_gen: u64) -> CallerContext {
    CallerContext {
        window_label: "main".into(),
        webview_label: "main".into(),
        origin: "tauri://localhost".into(),
        conn_generation: conn_gen,
        owner_id: owner.into(),
    }
}

#[test]
fn stream_100k_rows_exact_sum_snowflake_and_chunk_bounds() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("spike_100k.db");
    let seeded = ensure_spike_dataset(&db_path, SPIKE_DATASET_ROWS).unwrap();
    assert_eq!(seeded, 100_000);

    let manager = TaskManager::new(db_path, AclPolicy::default());
    let caller = valid_caller("tab-1", manager.current_conn_generation());
    let (tx, rx) = mpsc::channel();
    let sink: Arc<dyn StreamSink> = Arc::new(TestSink { tx });

    let start = manager
        .start_task(
            caller.clone(),
            TaskStartRequest {
                sql: "SELECT id, snowflake_id, amount_val, payload FROM spike_records ORDER BY id ASC".into(),
                owner_id: caller.owner_id.clone(),
                conn_generation: caller.conn_generation,
                ack_timeout_ms: Some(15_000),
                max_rows_per_chunk: None,
            },
            sink,
        )
        .unwrap();

    let mut expected_seq: u64 = 0;
    let mut total_rows: i64 = 0;
    let mut sum_amount: i128 = 0;
    let mut terminal_count: usize = 0;

    while let Ok(ev) = rx.recv_timeout(Duration::from_secs(30)) {
        match ev {
            StreamEvent::Chunk {
                task_id,
                seq,
                rows,
                byte_size,
                ..
            } => {
                assert_eq!(task_id, start.task_id);
                assert_eq!(seq, expected_seq, "chunk seq must be strictly contiguous");
                expected_seq += 1;
                assert!(!rows.is_empty() && rows.len() <= MAX_ROWS_PER_CHUNK);
                assert!(
                    byte_size <= MAX_CHUNK_BYTES,
                    "chunk {seq} exceeded 256 KiB ({byte_size})"
                );

                // Verify every single 19-digit snowflake ID & exact amount sum
                for row in &rows {
                    total_rows += 1;
                    let expected_sf = (SNOWFLAKE_BASE + total_rows).to_string();
                    assert_eq!(
                        row[1],
                        ValueEnvelope::Int64 { text: expected_sf },
                        "19-digit Snowflake ID must match exact decimal string at row {total_rows}"
                    );
                    match &row[2] {
                        ValueEnvelope::Int64 { text } => {
                            let val: i128 = text.parse().unwrap();
                            assert_eq!(val, total_rows as i128);
                            sum_amount += val;
                        }
                        other => panic!("expected Int64 amount_val, got {other:?}"),
                    }
                }

                // Acknowledge this chunk
                let ack = manager
                    .ack_task(
                        caller.clone(),
                        TaskAckRequest {
                            task_id: start.task_id.clone(),
                            ack_seq: seq,
                            owner_id: caller.owner_id.clone(),
                            conn_generation: caller.conn_generation,
                        },
                    )
                    .unwrap();
                assert!(ack.in_flight <= MAX_IN_FLIGHT);
            }
            StreamEvent::Terminal {
                status,
                total_rows: tr,
                total_chunks: tc,
                ..
            } => {
                terminal_count += 1;
                assert_eq!(status, TerminalStatus::Completed);
                assert_eq!(tr, 100_000);
                assert_eq!(tc, expected_seq);
                break;
            }
        }
    }

    // Ensure no extra late events arrive
    assert!(rx.recv_timeout(Duration::from_millis(120)).is_err());
    assert_eq!(
        terminal_count, 1,
        "exactly one terminal event must be emitted"
    );
    assert_eq!(total_rows, 100_000);
    assert_eq!(sum_amount, 5_000_050_000);
    assert!(manager.wait_until_idle(Duration::from_secs(3)));
    assert_eq!(manager.active_task_count(), 0);
    assert_eq!(manager.active_worker_count(), 0);
}

#[test]
fn backpressure_pause_ack_10s_and_reject_invalid_acks() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("spike_bp.db");
    ensure_spike_dataset(&db_path, 20_000).unwrap();

    let manager = TaskManager::new(db_path, AclPolicy::default());
    let caller = valid_caller("tab-bp", manager.current_conn_generation());
    let (tx, rx) = mpsc::channel();
    let sink: Arc<dyn StreamSink> = Arc::new(TestSink { tx });

    let start = manager
        .start_task(
            caller.clone(),
            TaskStartRequest {
                sql: "SELECT id, snowflake_id, amount_val, payload FROM spike_records ORDER BY id ASC".into(),
                owner_id: caller.owner_id.clone(),
                conn_generation: caller.conn_generation,
                // Allow > 10s pause without timing out so we can assert 10s stability
                ack_timeout_ms: Some(20_000),
                max_rows_per_chunk: Some(500),
            },
            sink,
        )
        .unwrap();

    // Receive exactly MAX_IN_FLIGHT (4) chunks without ACKing
    for expected in 0..MAX_IN_FLIGHT {
        match rx.recv_timeout(Duration::from_secs(5)).unwrap() {
            StreamEvent::Chunk { seq, .. } => assert_eq!(seq, expected),
            other => panic!("expected chunk {expected}, got {other:?}"),
        }
    }

    // Must NOT receive chunk 4 while ACK is paused
    assert!(rx.recv_timeout(Duration::from_millis(250)).is_err());
    assert_eq!(manager.task_in_flight(&start.task_id), Some(MAX_IN_FLIGHT));

    // Snapshot rows_read and hold ACK paused for a full 10 seconds
    let rows_before = manager.task_rows_read(&start.task_id).unwrap();
    assert_eq!(rows_before, MAX_IN_FLIGHT * 500);

    // Attempt ahead/forged ACK (seq 99) -> MUST be rejected and NOT increase credits
    let err_ahead = manager
        .ack_task(
            caller.clone(),
            TaskAckRequest {
                task_id: start.task_id.clone(),
                ack_seq: 99,
                owner_id: caller.owner_id.clone(),
                conn_generation: caller.conn_generation,
            },
        )
        .unwrap_err();
    assert!(matches!(err_ahead, TaskError::InvalidAck(_)));
    assert_eq!(manager.task_in_flight(&start.task_id), Some(MAX_IN_FLIGHT));

    // Sleep 10s to verify read count remains strictly flat while backpressured
    thread::sleep(Duration::from_secs(10));
    let rows_after = manager.task_rows_read(&start.task_id).unwrap();
    assert_eq!(
        rows_after, rows_before,
        "worker must remain strictly blocked during 10s ACK pause"
    );
    assert!(rx.try_recv().is_err(), "no chunk may bypass credit gate");

    // ACK seq 0 once -> valid, releases 1 credit
    let ok0 = manager
        .ack_task(
            caller.clone(),
            TaskAckRequest {
                task_id: start.task_id.clone(),
                ack_seq: 0,
                owner_id: caller.owner_id.clone(),
                conn_generation: caller.conn_generation,
            },
        )
        .unwrap();
    assert_eq!(ok0.accepted_seq, 0);

    // Duplicate ACK seq 0 -> MUST be rejected and NOT increase credits
    let err_dup = manager
        .ack_task(
            caller.clone(),
            TaskAckRequest {
                task_id: start.task_id.clone(),
                ack_seq: 0,
                owner_id: caller.owner_id.clone(),
                conn_generation: caller.conn_generation,
            },
        )
        .unwrap_err();
    assert!(matches!(err_dup, TaskError::InvalidAck(_)));

    // Receive seq 4 (the 1 credit released by ack_seq 0), then cancel cleanly
    match rx.recv_timeout(Duration::from_secs(3)).unwrap() {
        StreamEvent::Chunk { seq, .. } => assert_eq!(seq, 4),
        other => panic!("expected chunk 4 after 1 credit released, got {other:?}"),
    }
    assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());

    manager.cancel_window_tasks("main");
    assert!(manager.wait_until_idle(Duration::from_secs(3)));
}

#[test]
fn wide_rows_flush_early_to_stay_within_256_kib() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("spike_wide.db");
    ensure_spike_dataset(&db_path, 1_000).unwrap();

    let manager = TaskManager::new(db_path, AclPolicy::default());
    let caller = valid_caller("tab-wide", manager.current_conn_generation());
    let (tx, rx) = mpsc::channel();
    let sink: Arc<dyn StreamSink> = Arc::new(TestSink { tx });

    let start = manager
        .start_task(
            caller.clone(),
            TaskStartRequest {
                sql: "SELECT id, printf('%02048d', id) AS wide_col FROM spike_records ORDER BY id ASC".into(),
                owner_id: caller.owner_id.clone(),
                conn_generation: caller.conn_generation,
                ack_timeout_ms: Some(10_000),
                max_rows_per_chunk: Some(500),
            },
            sink,
        )
        .unwrap();

    let mut chunk_count = 0u64;
    let mut total_rows = 0usize;
    while let Ok(ev) = rx.recv_timeout(Duration::from_secs(10)) {
        match ev {
            StreamEvent::Chunk {
                seq,
                rows,
                byte_size,
                ..
            } => {
                assert!(byte_size <= MAX_CHUNK_BYTES);
                assert!(
                    rows.len() < 500,
                    "2 KiB rows must flush well before 500 rows to stay <= 256 KiB"
                );
                chunk_count += 1;
                total_rows += rows.len();
                manager
                    .ack_task(
                        caller.clone(),
                        TaskAckRequest {
                            task_id: start.task_id.clone(),
                            ack_seq: seq,
                            owner_id: caller.owner_id.clone(),
                            conn_generation: caller.conn_generation,
                        },
                    )
                    .unwrap();
            }
            StreamEvent::Terminal { status, .. } => {
                assert_eq!(status, TerminalStatus::Completed);
                break;
            }
        }
    }
    assert_eq!(total_rows, 1_000);
    assert!(chunk_count > 2);
    assert!(manager.wait_until_idle(Duration::from_secs(2)));
}
