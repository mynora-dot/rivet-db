use crate::api::protocol_v1::{
    ApiError, ErrorCode, QueryRequest, QueryStreamEventV1, QueryV1AckRequest, QueryV1AckResponse,
    QueryV1CancelAck, QueryV1CancelRequest, QueryV1Sink, QueryV1StartResponse,
};
use crate::drivers::lease::ConnectionRegistry;
use crate::protocol::CallerContext;
use crate::security::masking::{DefaultMaskingPolicy, MaskingPolicy};
use crate::tasks::TaskManager;
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::{State, WebviewWindow};

struct TauriQueryV1ChannelSink {
    channel: Channel<QueryStreamEventV1>,
}

impl QueryV1Sink for TauriQueryV1ChannelSink {
    fn send(&self, event: QueryStreamEventV1) -> Result<(), String> {
        self.channel.send(event).map_err(|e| e.to_string())
    }
}

fn caller_from_window_v1(
    window: &WebviewWindow,
    owner_id: String,
    conn_generation: u64,
) -> Result<CallerContext, ApiError> {
    let url = window.url().map_err(|e| {
        ApiError::new(
            ErrorCode::Forbidden,
            format!("unable to inspect webview url: {e}"),
        )
    })?;
    Ok(CallerContext {
        window_label: window.label().to_string(),
        webview_label: window.label().to_string(),
        origin: url.as_str().to_string(),
        conn_generation,
        owner_id,
    })
}

/// Strictly routes `query_v1_start` through registered `ConnectionRegistry` leases and
/// `DefaultMaskingPolicy` across SQLite / PostgreSQL / MySQL. Never silently falls back
/// to a local SQLite dataset for unregistered connection IDs.
#[tauri::command]
pub fn query_v1_start(
    window: WebviewWindow,
    manager: State<'_, Arc<TaskManager>>,
    registry: State<'_, Arc<ConnectionRegistry>>,
    masking: State<'_, Arc<DefaultMaskingPolicy>>,
    request: QueryRequest,
    on_event: Channel<QueryStreamEventV1>,
) -> Result<QueryV1StartResponse, ApiError> {
    let caller = caller_from_window_v1(&window, request.owner_id.clone(), request.generation)?;
    let sink: Arc<dyn QueryV1Sink> = Arc::new(TauriQueryV1ChannelSink { channel: on_event });
    let policy: Arc<dyn MaskingPolicy> = masking.inner().clone();
    manager.start_query_v1_with_registry_and_masking(&registry, policy, caller, request, sink)
}

#[tauri::command]
pub fn query_v1_ack(
    window: WebviewWindow,
    manager: State<'_, Arc<TaskManager>>,
    request: QueryV1AckRequest,
) -> Result<QueryV1AckResponse, ApiError> {
    let caller = caller_from_window_v1(&window, request.owner_id.clone(), request.generation)?;
    manager.ack_query_v1(caller, request)
}

#[tauri::command]
pub fn query_v1_cancel(
    window: WebviewWindow,
    manager: State<'_, Arc<TaskManager>>,
    request: QueryV1CancelRequest,
) -> Result<QueryV1CancelAck, ApiError> {
    let caller = caller_from_window_v1(&window, request.owner_id.clone(), request.generation)?;
    manager.cancel_query_v1(caller, request)
}
