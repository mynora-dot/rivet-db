use rivet_db_lib::protocol::{
    CallerContext, CancelState, StreamEvent, StreamSink, TaskCancelRequest, TaskStartRequest,
    TerminalStatus, MAX_IN_FLIGHT,
};
use rivet_db_lib::sqlite::ensure_spike_dataset;
use rivet_db_lib::tasks::{AclPolicy, TaskManager};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};
use tempfile::tempdir;

struct ChannelTestSink {
    tx: mpsc::Sender<StreamEvent>,
}
impl StreamSink for ChannelTestSink {
    fn send(&self, event: StreamEvent) -> Result<(), String> {
        self.tx.send(event).map_err(|e| e.to_string())
    }
}

struct FailingSink {
    sent: AtomicUsize,
    fail_after: usize,
    tx: mpsc::Sender<StreamEvent>,
}
impl StreamSink for FailingSink {
    fn send(&self, event: StreamEvent) -> Result<(), String> {
        let idx = self.sent.fetch_add(1, Ordering::SeqCst);
        if idx >= self.fail_after {
            return Err("simulated webview channel closed".into());
        }
        let _ = self.tx.send(event);
        Ok(())
    }
}

fn caller(owner: &str, gen: u64) -> CallerContext {
    CallerContext {
        window_label: "main".into(),
        webview_label: "main".into(),
        origin: "tauri://localhost".into(),
        conn_generation: gen,
        owner_id: owner.into(),
    }
}

fn collect_terminals(rx: &mpsc::Receiver<StreamEvent>, wait: Duration) -> Vec<TerminalStatus> {
    let mut terms = Vec::new();
    let deadline = Instant::now() + wait;
    while Instant::now() < deadline {
        let rem = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(rem.min(Duration::from_millis(120))) {
            Ok(StreamEvent::Terminal { status, .. }) => terms.push(status),
            Ok(StreamEvent::Chunk { .. }) => {}
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if !terms.is_empty() {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    terms
}

#[test]
fn cancel_during_active_heavy_sql_interrupts_sqlite() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("cancel_sql.db");
    ensure_spike_dataset(&db_path, 100).unwrap();

    let manager = TaskManager::new(db_path, AclPolicy::default());
    let c = caller("tab-heavy", manager.current_conn_generation());
    let (tx, rx) = mpsc::channel();
    let sink: Arc<dyn StreamSink> = Arc::new(ChannelTestSink { tx });

    // Heavy CPU-bound recursive CTE inside SQLite engine
    let heavy_sql = "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 25000000) SELECT SUM(x) FROM cnt";

    let start = manager
        .start_task(
            c.clone(),
            TaskStartRequest {
                sql: heavy_sql.into(),
                owner_id: c.owner_id.clone(),
                conn_generation: c.conn_generation,
                ack_timeout_ms: Some(15_000),
                max_rows_per_chunk: None,
            },
            sink,
        )
        .unwrap();

    thread::sleep(Duration::from_millis(80));
    let t0 = Instant::now();
    let ack = manager
        .cancel_task(
            c.clone(),
            TaskCancelRequest {
                task_id: start.task_id.clone(),
                owner_id: c.owner_id.clone(),
                conn_generation: c.conn_generation,
                reason: Some("user clicked cancel".into()),
            },
        )
        .unwrap();
    assert_eq!(ack.state, CancelState::Signaled);

    let terms = collect_terminals(&rx, Duration::from_secs(4));
    assert_eq!(terms, vec![TerminalStatus::Cancelled]);
    assert!(t0.elapsed() < Duration::from_secs(3));
    assert!(manager.wait_until_idle(Duration::from_secs(2)));

    // Second cancel must be idempotent and never emit a second terminal event
    let ack2 = manager
        .cancel_task(
            c.clone(),
            TaskCancelRequest {
                task_id: start.task_id,
                owner_id: c.owner_id,
                conn_generation: c.conn_generation,
                reason: None,
            },
        )
        .unwrap();
    assert_eq!(ack2.state, CancelState::AlreadyTerminal);
    assert!(rx.recv_timeout(Duration::from_millis(100)).is_err());
}

#[test]
fn cancel_while_blocked_on_full_credit_queue_wakes_immediately() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("cancel_full.db");
    ensure_spike_dataset(&db_path, 10_000).unwrap();

    let manager = TaskManager::new(db_path, AclPolicy::default());
    let c = caller("tab-full", manager.current_conn_generation());
    let (tx, rx) = mpsc::channel();
    let sink: Arc<dyn StreamSink> = Arc::new(ChannelTestSink { tx });

    let start = manager
        .start_task(
            c.clone(),
            TaskStartRequest {
                sql: "SELECT id, snowflake_id FROM spike_records ORDER BY id ASC".into(),
                owner_id: c.owner_id.clone(),
                conn_generation: c.conn_generation,
                ack_timeout_ms: Some(20_000),
                max_rows_per_chunk: Some(500),
            },
            sink,
        )
        .unwrap();

    for _ in 0..MAX_IN_FLIGHT {
        rx.recv_timeout(Duration::from_secs(3)).unwrap();
    }
    assert_eq!(manager.task_in_flight(&start.task_id), Some(MAX_IN_FLIGHT));

    let t0 = Instant::now();
    manager
        .cancel_task(
            c.clone(),
            TaskCancelRequest {
                task_id: start.task_id,
                owner_id: c.owner_id,
                conn_generation: c.conn_generation,
                reason: Some("tab closed".into()),
            },
        )
        .unwrap();

    let terms = collect_terminals(&rx, Duration::from_secs(2));
    assert_eq!(terms, vec![TerminalStatus::Cancelled]);
    assert!(t0.elapsed() < Duration::from_millis(500));
    assert!(manager.wait_until_idle(Duration::from_secs(2)));
}

#[test]
fn cancel_automatically_on_ack_timeout() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("cancel_timeout.db");
    ensure_spike_dataset(&db_path, 10_000).unwrap();

    let manager = TaskManager::new(db_path, AclPolicy::default());
    let c = caller("tab-timeout", manager.current_conn_generation());
    let (tx, rx) = mpsc::channel();
    let sink: Arc<dyn StreamSink> = Arc::new(ChannelTestSink { tx });

    manager
        .start_task(
            c.clone(),
            TaskStartRequest {
                sql: "SELECT id FROM spike_records ORDER BY id ASC".into(),
                owner_id: c.owner_id,
                conn_generation: c.conn_generation,
                ack_timeout_ms: Some(180),
                max_rows_per_chunk: Some(500),
            },
            sink,
        )
        .unwrap();

    let terms = collect_terminals(&rx, Duration::from_secs(3));
    assert_eq!(terms, vec![TerminalStatus::Cancelled]);
    assert!(manager.wait_until_idle(Duration::from_secs(2)));
}

#[test]
fn cancel_all_tasks_on_window_destroy_and_channel_send_failure() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("cancel_win.db");
    ensure_spike_dataset(&db_path, 10_000).unwrap();

    let manager = TaskManager::new(db_path, AclPolicy::default());

    // 1. Window destroy cancels active task cleanly
    let c1 = caller("tab-win", manager.current_conn_generation());
    let (tx1, rx1) = mpsc::channel();
    manager
        .start_task(
            c1.clone(),
            TaskStartRequest {
                sql: "SELECT id FROM spike_records ORDER BY id ASC".into(),
                owner_id: c1.owner_id,
                conn_generation: c1.conn_generation,
                ack_timeout_ms: Some(20_000),
                max_rows_per_chunk: Some(500),
            },
            Arc::new(ChannelTestSink { tx: tx1 }),
        )
        .unwrap();

    for _ in 0..MAX_IN_FLIGHT {
        rx1.recv_timeout(Duration::from_secs(3)).unwrap();
    }
    let cancelled_count = manager.cancel_window_tasks("main");
    assert_eq!(cancelled_count, 1);
    let terms = collect_terminals(&rx1, Duration::from_secs(2));
    assert_eq!(terms, vec![TerminalStatus::Cancelled]);
    assert!(manager.wait_until_idle(Duration::from_secs(2)));

    // 2. Channel send failure triggers immediate worker shutdown & cleanup
    let c2 = caller("tab-fail-send", manager.current_conn_generation());
    let (tx2, _rx2) = mpsc::channel();
    let failing = Arc::new(FailingSink {
        sent: AtomicUsize::new(0),
        fail_after: 1,
        tx: tx2,
    });
    manager
        .start_task(
            c2.clone(),
            TaskStartRequest {
                sql: "SELECT id FROM spike_records ORDER BY id ASC".into(),
                owner_id: c2.owner_id,
                conn_generation: c2.conn_generation,
                ack_timeout_ms: Some(5_000),
                max_rows_per_chunk: Some(500),
            },
            failing,
        )
        .unwrap();

    assert!(manager.wait_until_idle(Duration::from_secs(3)));
    assert_eq!(manager.active_task_count(), 0);
    assert_eq!(manager.active_worker_count(), 0);
}
