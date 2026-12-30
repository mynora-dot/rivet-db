pub mod ai;
pub mod connection;
pub mod data_sync;
pub mod grid;
pub mod mutation;
pub mod ops;
pub mod query;
pub mod redis;
pub mod schema;
pub mod settings;
pub mod transaction;
pub mod transfer;
pub mod workspace;
pub mod write_limit;
mod write_outcome;

use crate::protocol::{
    CallerContext, CancelAck, DatasetInfo, StreamEvent, StreamSink, TaskAckRequest,
    TaskAckResponse, TaskCancelRequest, TaskError, TaskStartRequest, TaskStartResponse,
    SPIKE_DATASET_ROWS,
};
use crate::tasks::TaskManager;
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::{State, WebviewWindow};

struct TauriChannelSink {
    channel: Channel<StreamEvent>,
}

impl StreamSink for TauriChannelSink {
    fn send(&self, event: StreamEvent) -> Result<(), String> {
        self.channel.send(event).map_err(|e| e.to_string())
    }
}

fn caller_from_window(
    window: &WebviewWindow,
    owner_id: String,
    conn_generation: u64,
) -> Result<CallerContext, TaskError> {
    let url = window
        .url()
        .map_err(|e| TaskError::Forbidden(format!("unable to inspect webview url: {e}")))?;
    Ok(CallerContext {
        window_label: window.label().to_string(),
        webview_label: window.label().to_string(),
        origin: url.as_str().to_string(),
        conn_generation,
        owner_id,
    })
}

#[tauri::command]
pub fn spike_dataset_info(manager: State<'_, Arc<TaskManager>>) -> Result<DatasetInfo, TaskError> {
    let expected_sum = (SPIKE_DATASET_ROWS as i128 * (SPIKE_DATASET_ROWS as i128 + 1)) / 2;
    Ok(DatasetInfo {
        db_path: manager.db_path().to_string_lossy().into_owned(),
        row_count: SPIKE_DATASET_ROWS,
        expected_sum: expected_sum.to_string(),
        conn_generation: manager.current_conn_generation(),
    })
}

#[tauri::command]
pub fn task_start(
    window: WebviewWindow,
    manager: State<'_, Arc<TaskManager>>,
    request: TaskStartRequest,
    on_event: Channel<StreamEvent>,
) -> Result<TaskStartResponse, TaskError> {
    let caller = caller_from_window(&window, request.owner_id.clone(), request.conn_generation)?;
    let sink: Arc<dyn StreamSink> = Arc::new(TauriChannelSink { channel: on_event });
    manager.start_task(caller, request, sink)
}

#[tauri::command]
pub fn task_ack(
    window: WebviewWindow,
    manager: State<'_, Arc<TaskManager>>,
    request: TaskAckRequest,
) -> Result<TaskAckResponse, TaskError> {
    let caller = caller_from_window(&window, request.owner_id.clone(), request.conn_generation)?;
    manager.ack_task(caller, request)
}

#[tauri::command]
pub fn task_cancel(
    window: WebviewWindow,
    manager: State<'_, Arc<TaskManager>>,
    request: TaskCancelRequest,
) -> Result<CancelAck, TaskError> {
    let caller = caller_from_window(&window, request.owner_id.clone(), request.conn_generation)?;
    manager.cancel_task(caller, request)
}
