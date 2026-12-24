use crate::api::protocol_v1::{
    ApiError, ErrorCode, QueryRequest, QueryStreamEventV1, QueryV1AckRequest, QueryV1AckResponse,
    QueryV1CancelAck, QueryV1CancelRequest, QueryV1Sink, QueryV1StartResponse,
};
use crate::drivers::lease::ConnectionRegistry;
use crate::protocol::CallerContext;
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

#[tauri::command]
pub fn query_v1_start(
    window: WebviewWindow,
    manager: State<'_, Arc<TaskManager>>,
    registry: State<'_, Arc<ConnectionRegistry>>,
    request: QueryRequest,
    on_event: Channel<QueryStreamEventV1>,
) -> Result<QueryV1StartResponse, ApiError> {
    let caller = caller_from_window_v1(&window, request.owner_id.clone(), request.generation)?;
    let sink: Arc<dyn QueryV1Sink> = Arc::new(TauriQueryV1ChannelSink { channel: on_event });
    if registry.current_generation(&request.conn_id).is_ok() {
        manager.start_query_v1_with_registry(&registry, caller, request, sink)
    } else {
        manager.start_query_v1(caller, request, sink)
    }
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
