use rivet_db_lib::protocol::{
    CallerContext, StreamEvent, StreamSink, TaskAckRequest, TaskCancelRequest, TaskError,
    TaskStartRequest,
};
use rivet_db_lib::sqlite::ensure_spike_dataset;
use rivet_db_lib::tasks::{AclPolicy, TaskManager};
use std::sync::{mpsc, Arc};
use std::time::Duration;
use tempfile::tempdir;

struct NullSink;
impl StreamSink for NullSink {
    fn send(&self, _event: StreamEvent) -> Result<(), String> {
        Ok(())
    }
}

struct RecSink(mpsc::Sender<StreamEvent>);
impl StreamSink for RecSink {
    fn send(&self, event: StreamEvent) -> Result<(), String> {
        let _ = self.0.send(event);
        Ok(())
    }
}

#[test]
fn acl_rejects_unauthorized_window_remote_origin_wrong_owner_and_stale_generation() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("acl.db");
    ensure_spike_dataset(&db_path, 5_000).unwrap();

    let manager = TaskManager::new(db_path, AclPolicy::default());
    let gen = manager.current_conn_generation();

    let make_req = |owner: &str, g: u64| TaskStartRequest {
        sql: "SELECT id FROM spike_records ORDER BY id ASC".into(),
        owner_id: owner.into(),
        conn_generation: g,
        ack_timeout_ms: Some(15_000),
        max_rows_per_chunk: Some(500),
    };

    // 1. Unauthorized window ("popup") rejected on start
    let bad_win = CallerContext {
        window_label: "popup".into(),
        webview_label: "popup".into(),
        origin: "tauri://localhost".into(),
        conn_generation: gen,
        owner_id: "tab-1".into(),
    };
    assert!(matches!(
        manager.start_task(bad_win.clone(), make_req("tab-1", gen), Arc::new(NullSink)),
        Err(TaskError::Forbidden(_))
    ));

    // 2. Unauthorized remote origin rejected on start
    let bad_origin = CallerContext {
        window_label: "main".into(),
        webview_label: "main".into(),
        origin: "https://evil.example.com/inject".into(),
        conn_generation: gen,
        owner_id: "tab-1".into(),
    };
    assert!(matches!(
        manager.start_task(
            bad_origin.clone(),
            make_req("tab-1", gen),
            Arc::new(NullSink)
        ),
        Err(TaskError::Forbidden(_))
    ));

    // 3. Multi-statement and write SQL rejected on start
    let valid_a = CallerContext {
        window_label: "main".into(),
        webview_label: "main".into(),
        origin: "tauri://localhost".into(),
        conn_generation: gen,
        owner_id: "tab-A".into(),
    };
    assert!(matches!(
        manager.start_task(
            valid_a.clone(),
            TaskStartRequest {
                sql: "SELECT 1; DELETE FROM spike_records;".into(),
                owner_id: "tab-A".into(),
                conn_generation: gen,
                ack_timeout_ms: None,
                max_rows_per_chunk: None,
            },
            Arc::new(NullSink),
        ),
        Err(TaskError::Forbidden(_))
    ));

    // 4. Start valid task owned by tab-A
    let (tx, rx) = mpsc::channel();
    let started = manager
        .start_task(
            valid_a.clone(),
            make_req("tab-A", gen),
            Arc::new(RecSink(tx)),
        )
        .unwrap();
    // Wait for first chunk
    rx.recv_timeout(Duration::from_secs(3)).unwrap();

    // 5. Wrong owner (tab-B) rejected on ack AND cancel
    let valid_b = CallerContext {
        owner_id: "tab-B".into(),
        ..valid_a.clone()
    };
    assert!(matches!(
        manager.ack_task(
            valid_b.clone(),
            TaskAckRequest {
                task_id: started.task_id.clone(),
                ack_seq: 0,
                owner_id: "tab-B".into(),
                conn_generation: gen,
            }
        ),
        Err(TaskError::Forbidden(_))
    ));
    assert!(matches!(
        manager.cancel_task(
            valid_b.clone(),
            TaskCancelRequest {
                task_id: started.task_id.clone(),
                owner_id: "tab-B".into(),
                conn_generation: gen,
                reason: None,
            }
        ),
        Err(TaskError::Forbidden(_))
    ));

    // 6. Unauthorized window & remote origin rejected on ack AND cancel
    assert!(matches!(
        manager.ack_task(
            bad_win.clone(),
            TaskAckRequest {
                task_id: started.task_id.clone(),
                ack_seq: 0,
                owner_id: "tab-A".into(),
                conn_generation: gen,
            }
        ),
        Err(TaskError::Forbidden(_))
    ));
    assert!(matches!(
        manager.cancel_task(
            bad_origin,
            TaskCancelRequest {
                task_id: started.task_id.clone(),
                owner_id: "tab-A".into(),
                conn_generation: gen,
                reason: None,
            }
        ),
        Err(TaskError::Forbidden(_))
    ));

    // 7. Stale conn_generation rejected after bump
    let old_gen = gen;
    let _new_gen = manager.bump_conn_generation();
    assert!(matches!(
        manager.ack_task(
            valid_a.clone(),
            TaskAckRequest {
                task_id: started.task_id.clone(),
                ack_seq: 0,
                owner_id: "tab-A".into(),
                conn_generation: old_gen,
            }
        ),
        Err(TaskError::Forbidden(_))
    ));

    // Cleanup via window cancel
    manager.cancel_window_tasks("main");
    assert!(manager.wait_until_idle(Duration::from_secs(3)));
}
