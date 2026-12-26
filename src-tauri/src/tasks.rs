use crate::api::protocol_v1::{
    ApiError, ErrorCode, QueryRequest, QueryStreamEventV1, QueryV1AckRequest, QueryV1AckResponse,
    QueryV1CancelAck, QueryV1CancelRequest, QueryV1Sink, QueryV1StartResponse, ValueEnvelopeV2,
    QUERY_PROTOCOL_VERSION,
};
use crate::drivers::lease::ConnectionRegistry;
use crate::drivers::{ColumnMeta, ConnectionGeneration, ConnectionLease, EngineDriver};
use crate::protocol::{
    CallerContext, CancelAck, CancelState, StreamEvent, StreamSink, TaskAckRequest,
    TaskAckResponse, TaskCancelRequest, TaskError, TaskStartRequest, TaskStartResponse,
    TerminalStatus, ValueEnvelope, DEFAULT_ACK_TIMEOUT_MS, MAX_CHUNK_BYTES, MAX_IN_FLIGHT,
    MAX_ROWS_PER_CHUNK,
};
use crate::security::masking::{
    DefaultMaskingPolicy, MaskAction, MaskingContext, MaskingPolicy, OwnedRow,
};
use crate::security::sql_guard::{
    DefaultSqlGuard, SqlDialect, SqlExecutionMode, SqlGuard, SqlGuardRequest,
};
use crate::sqlite::{open_readonly_worker_conn, value_ref_to_envelope, value_ref_to_envelope_v2};
use rusqlite::{Connection, InterruptHandle};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct AclPolicy {
    pub allowed_windows: HashSet<String>,
    pub allowed_origins: HashSet<String>,
}

impl Default for AclPolicy {
    fn default() -> Self {
        let mut allowed_windows = HashSet::new();
        allowed_windows.insert("main".to_string());

        let mut allowed_origins = HashSet::new();
        for origin in [
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
            "http://localhost:1420",
            "http://127.0.0.1:1420",
        ] {
            allowed_origins.insert(origin.to_string());
        }

        Self {
            allowed_windows,
            allowed_origins,
        }
    }
}

impl AclPolicy {
    pub fn normalize_origin(url: &str) -> String {
        let trimmed = url.trim();
        if let Some(scheme_end) = trimmed.find("://") {
            let after_scheme = &trimmed[scheme_end + 3..];
            let host_port = after_scheme
                .split(['/', '?', '#'])
                .next()
                .unwrap_or_default();
            format!(
                "{}://{}",
                trimmed[..scheme_end].to_ascii_lowercase(),
                host_port.to_ascii_lowercase()
            )
        } else {
            trimmed.to_ascii_lowercase()
        }
    }

    pub fn validate_caller(
        &self,
        caller: &CallerContext,
        expected_conn_gen: u64,
    ) -> Result<(), TaskError> {
        if !self.allowed_windows.contains(&caller.window_label) {
            return Err(TaskError::Forbidden(format!(
                "window '{}' is not permitted",
                caller.window_label
            )));
        }
        let norm_origin = Self::normalize_origin(&caller.origin);
        if !self.allowed_origins.contains(&norm_origin) {
            return Err(TaskError::Forbidden(format!(
                "origin '{}' is not permitted",
                norm_origin
            )));
        }
        if caller.owner_id.trim().is_empty() {
            return Err(TaskError::Forbidden("owner_id must not be empty".into()));
        }
        if caller.conn_generation != expected_conn_gen {
            return Err(TaskError::Forbidden(format!(
                "stale conn_generation {} (expected {})",
                caller.conn_generation, expected_conn_gen
            )));
        }
        Ok(())
    }

    pub fn validate_caller_identity_v1(&self, caller: &CallerContext) -> Result<(), ApiError> {
        if !self.allowed_windows.contains(&caller.window_label) {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                format!("window '{}' is not permitted", caller.window_label),
            ));
        }
        let norm_origin = Self::normalize_origin(&caller.origin);
        if !self.allowed_origins.contains(&norm_origin) {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                format!("origin '{}' is not permitted", norm_origin),
            ));
        }
        if caller.owner_id.trim().is_empty() {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "owner_id must not be empty",
            ));
        }
        Ok(())
    }

    pub fn validate_caller_v1(
        &self,
        caller: &CallerContext,
        expected_conn_gen: u64,
    ) -> Result<(), ApiError> {
        self.validate_caller_identity_v1(caller)?;
        if caller.conn_generation != expected_conn_gen {
            return Err(ApiError::new(
                ErrorCode::StaleGeneration,
                format!(
                    "stale conn_generation {} (expected {})",
                    caller.conn_generation, expected_conn_gen
                ),
            ));
        }
        Ok(())
    }
}

enum WorkerProtocol {
    Legacy(Arc<dyn StreamSink>),
    QueryV1 {
        conn_id: String,
        sink: Arc<dyn QueryV1Sink>,
        masking: Arc<dyn MaskingPolicy>,
        row_limit: Option<u64>,
    },
}

enum RowCells {
    Legacy(Vec<ValueEnvelope>),
    QueryV1(Vec<ValueEnvelopeV2>),
}

impl RowCells {
    fn encoded_len(&self) -> usize {
        match self {
            Self::Legacy(cells) => serde_json::to_vec(cells)
                .map(|b| b.len() + 1)
                .unwrap_or(256),
            Self::QueryV1(cells) => serde_json::to_vec(cells)
                .map(|b| b.len() + 1)
                .unwrap_or(256),
        }
    }
}

enum ChunkBatch {
    Legacy(Vec<Vec<ValueEnvelope>>),
    QueryV1(Vec<Vec<ValueEnvelopeV2>>),
}

impl ChunkBatch {
    fn new_for(proto: &WorkerProtocol, capacity: usize) -> Self {
        match proto {
            WorkerProtocol::Legacy(_) => Self::Legacy(Vec::with_capacity(capacity)),
            WorkerProtocol::QueryV1 { .. } => Self::QueryV1(Vec::with_capacity(capacity)),
        }
    }

    fn is_empty(&self) -> bool {
        match self {
            Self::Legacy(rows) => rows.is_empty(),
            Self::QueryV1(rows) => rows.is_empty(),
        }
    }

    fn len(&self) -> usize {
        match self {
            Self::Legacy(rows) => rows.len(),
            Self::QueryV1(rows) => rows.len(),
        }
    }

    fn push(&mut self, row: RowCells) {
        match (self, row) {
            (Self::Legacy(rows), RowCells::Legacy(cells)) => rows.push(cells),
            (Self::QueryV1(rows), RowCells::QueryV1(cells)) => rows.push(cells),
            _ => unreachable!("worker protocol and chunk batch variant mismatch"),
        }
    }
}

struct TaskInner {
    next_sent_seq: u64,
    next_expected_ack: u64,
    cancel_requested: bool,
    cancel_reason: Option<String>,
    terminal_emitted: bool,
    terminal_status: Option<TerminalStatus>,
    interrupt_handle: Option<InterruptHandle>,
    cancel_hook: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl TaskInner {
    fn in_flight(&self) -> u64 {
        self.next_sent_seq.saturating_sub(self.next_expected_ack)
    }
}

struct TaskControl {
    task_id: String,
    owner: CallerContext,
    conn_id: Option<String>,
    inner: Mutex<TaskInner>,
    cond: Condvar,
    rows_read: AtomicU64,
}

impl TaskControl {
    fn new(task_id: String, owner: CallerContext, conn_id: Option<String>) -> Self {
        Self {
            task_id,
            owner,
            conn_id,
            inner: Mutex::new(TaskInner {
                next_sent_seq: 0,
                next_expected_ack: 0,
                cancel_requested: false,
                cancel_reason: None,
                terminal_emitted: false,
                terminal_status: None,
                interrupt_handle: None,
                cancel_hook: None,
            }),
            cond: Condvar::new(),
            rows_read: AtomicU64::new(0),
        }
    }

    fn verify_owner(&self, caller: &CallerContext) -> Result<(), TaskError> {
        let o = &self.owner;
        if o.window_label != caller.window_label
            || o.webview_label != caller.webview_label
            || AclPolicy::normalize_origin(&o.origin) != AclPolicy::normalize_origin(&caller.origin)
            || o.conn_generation != caller.conn_generation
            || o.owner_id != caller.owner_id
        {
            return Err(TaskError::Forbidden(
                "caller does not match bound task owner/window/webview/origin/generation".into(),
            ));
        }
        Ok(())
    }

    fn verify_owner_v1(&self, caller: &CallerContext, conn_id: &str) -> Result<(), ApiError> {
        if self.owner.conn_generation != caller.conn_generation {
            return Err(ApiError::new(
                ErrorCode::StaleGeneration,
                format!(
                    "stale conn_generation {} (bound {})",
                    caller.conn_generation, self.owner.conn_generation
                ),
            ));
        }
        self.verify_owner(caller)
            .map_err(|e| ApiError::new(ErrorCode::Forbidden, e.to_string()))?;
        if self.conn_id.as_deref() != Some(conn_id) {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "caller conn_id does not match bound query_v1 task",
            ));
        }
        Ok(())
    }

    fn request_cancel(&self, reason: String) -> CancelState {
        let hook = {
            let mut guard = self.inner.lock().unwrap();
            if guard.terminal_emitted {
                return CancelState::AlreadyTerminal;
            }
            if !guard.cancel_requested {
                guard.cancel_requested = true;
                guard.cancel_reason = Some(reason);
            }
            if let Some(ref handle) = guard.interrupt_handle {
                handle.interrupt();
            }
            let h = guard.cancel_hook.clone();
            self.cond.notify_all();
            h
        };
        if let Some(cb) = hook {
            cb();
        }
        CancelState::Signaled
    }

    fn emit_terminal_once(
        &self,
        proto: &WorkerProtocol,
        status: TerminalStatus,
        total_rows: u64,
        total_chunks: u64,
        reason: Option<String>,
    ) {
        let should_emit = {
            let mut guard = self.inner.lock().unwrap();
            if guard.terminal_emitted {
                false
            } else {
                guard.terminal_emitted = true;
                guard.terminal_status = Some(status);
                self.cond.notify_all();
                true
            }
        };

        if should_emit {
            match proto {
                WorkerProtocol::Legacy(sink) => {
                    let _ = sink.send(StreamEvent::Terminal {
                        task_id: self.task_id.clone(),
                        conn_generation: self.owner.conn_generation,
                        status,
                        total_rows,
                        total_chunks,
                        reason,
                    });
                }
                WorkerProtocol::QueryV1 { conn_id, sink, .. } => {
                    let _ = sink.send(QueryStreamEventV1::Terminal {
                        protocol_version: QUERY_PROTOCOL_VERSION,
                        task_id: self.task_id.clone(),
                        conn_id: conn_id.clone(),
                        conn_generation: self.owner.conn_generation,
                        status,
                        total_rows,
                        total_chunks,
                        reason,
                    });
                }
            }
        }
    }
}

struct TaskTombstone {
    owner: CallerContext,
    conn_id: Option<String>,
    _status: TerminalStatus,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveTaskSummary {
    pub task_id: String,
    pub conn_id: Option<String>,
    pub generation: u64,
    pub owner_id: String,
    pub window_label: String,
    pub rows_read: u64,
    pub cancel_requested: bool,
}

pub struct TaskManager {
    db_path: PathBuf,
    acl: AclPolicy,
    conn_generation: AtomicU64,
    active_workers: Arc<AtomicUsize>,
    tasks: Arc<Mutex<HashMap<String, Arc<TaskControl>>>>,
    tombstones: Arc<Mutex<HashMap<String, TaskTombstone>>>,
}

impl TaskManager {
    pub fn new(db_path: PathBuf, acl: AclPolicy) -> Self {
        Self {
            db_path,
            acl,
            conn_generation: AtomicU64::new(1),
            active_workers: Arc::new(AtomicUsize::new(0)),
            tasks: Arc::new(Mutex::new(HashMap::new())),
            tombstones: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn db_path(&self) -> &PathBuf {
        &self.db_path
    }

    pub fn current_conn_generation(&self) -> u64 {
        self.conn_generation.load(Ordering::SeqCst)
    }

    pub fn bump_conn_generation(&self) -> u64 {
        self.conn_generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn active_task_count(&self) -> usize {
        self.tasks.lock().unwrap().len()
    }

    pub fn active_worker_count(&self) -> usize {
        self.active_workers.load(Ordering::SeqCst)
    }

    pub fn task_rows_read(&self, task_id: &str) -> Option<u64> {
        self.tasks
            .lock()
            .unwrap()
            .get(task_id)
            .map(|c| c.rows_read.load(Ordering::SeqCst))
    }

    pub fn list_active_tasks(&self, conn_id: Option<&str>) -> Vec<ActiveTaskSummary> {
        let guard = self.tasks.lock().unwrap();
        let mut out = Vec::new();
        for ctrl in guard.values() {
            if let Some(filter_cid) = conn_id {
                if ctrl.conn_id.as_deref() != Some(filter_cid) {
                    continue;
                }
            }
            let cancel_requested = ctrl.inner.lock().unwrap().cancel_requested;
            out.push(ActiveTaskSummary {
                task_id: ctrl.task_id.clone(),
                conn_id: ctrl.conn_id.clone(),
                generation: ctrl.owner.conn_generation,
                owner_id: ctrl.owner.owner_id.clone(),
                window_label: ctrl.owner.window_label.clone(),
                rows_read: ctrl.rows_read.load(Ordering::SeqCst),
                cancel_requested,
            });
        }
        out
    }

    pub fn cancel_task_for_window(
        &self,
        window_label: &str,
        task_id: &str,
        reason: &str,
    ) -> Result<CancelState, ApiError> {
        let ctrl = {
            let guard = self.tasks.lock().unwrap();
            guard.get(task_id).cloned()
        };
        let Some(ctrl) = ctrl else {
            return Ok(CancelState::AlreadyTerminal);
        };
        if ctrl.owner.window_label != window_label {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "cannot cancel query task owned by another window",
            ));
        }
        Ok(ctrl.request_cancel(reason.to_string()))
    }

    pub fn task_in_flight(&self, task_id: &str) -> Option<u64> {
        self.tasks
            .lock()
            .unwrap()
            .get(task_id)
            .map(|c| c.inner.lock().unwrap().in_flight())
    }

    pub fn start_task(
        &self,
        caller: CallerContext,
        req: TaskStartRequest,
        sink: Arc<dyn StreamSink>,
    ) -> Result<TaskStartResponse, TaskError> {
        let cur_gen = self.current_conn_generation();
        self.acl.validate_caller(&caller, cur_gen)?;

        let sql = req.sql.trim().to_string();
        if sql.is_empty() {
            return Err(TaskError::InvalidRequest("SQL must not be empty".into()));
        }
        // Spike 1 strictly accepts read-only SELECT / WITH queries and rejects multi-statement scripts.
        if !is_single_readonly_select(&sql) {
            return Err(TaskError::Forbidden(
                "Spike 1 only permits single read-only SELECT/WITH statements".into(),
            ));
        }

        let max_rows = req
            .max_rows_per_chunk
            .unwrap_or(MAX_ROWS_PER_CHUNK)
            .clamp(1, MAX_ROWS_PER_CHUNK);
        let ack_timeout =
            Duration::from_millis(req.ack_timeout_ms.unwrap_or(DEFAULT_ACK_TIMEOUT_MS).max(50));

        let task_id = self.spawn_sqlite_task(
            caller,
            None,
            self.db_path.clone(),
            sql,
            max_rows,
            ack_timeout,
            WorkerProtocol::Legacy(sink),
        )?;

        Ok(TaskStartResponse {
            task_id,
            conn_generation: cur_gen,
            max_in_flight: MAX_IN_FLIGHT,
            max_rows_per_chunk: max_rows,
            max_chunk_bytes: MAX_CHUNK_BYTES,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_sqlite_task(
        &self,
        caller: CallerContext,
        conn_id: Option<String>,
        db_path: PathBuf,
        sql: String,
        max_rows: usize,
        ack_timeout: Duration,
        proto: WorkerProtocol,
    ) -> Result<String, TaskError> {
        let task_id = Uuid::new_v4().to_string();
        let control = Arc::new(TaskControl::new(task_id.clone(), caller, conn_id.clone()));

        {
            let mut map = self.tasks.lock().unwrap();
            map.insert(task_id.clone(), Arc::clone(&control));
        }

        let tasks_ref = Arc::clone(&self.tasks);
        let tombstones_ref = Arc::clone(&self.tombstones);
        let workers_ref = Arc::clone(&self.active_workers);
        let worker_control = Arc::clone(&control);
        let worker_task_id = task_id.clone();

        workers_ref.fetch_add(1, Ordering::SeqCst);

        let spawn_res = thread::Builder::new()
            .name(format!("rivet-sqlite-{}", &worker_task_id[..8]))
            .spawn(move || {
                run_sqlite_worker(
                    db_path,
                    sql,
                    max_rows,
                    ack_timeout,
                    worker_control.clone(),
                    proto,
                );

                let final_status = worker_control
                    .inner
                    .lock()
                    .unwrap()
                    .terminal_status
                    .unwrap_or(TerminalStatus::Failed);

                {
                    let mut map = tasks_ref.lock().unwrap();
                    map.remove(&worker_task_id);
                }
                {
                    let mut tombs = tombstones_ref.lock().unwrap();
                    if tombs.len() > 256 {
                        tombs.clear();
                    }
                    tombs.insert(
                        worker_task_id,
                        TaskTombstone {
                            owner: worker_control.owner.clone(),
                            conn_id,
                            _status: final_status,
                        },
                    );
                }
                workers_ref.fetch_sub(1, Ordering::SeqCst);
            });

        if let Err(err) = spawn_res {
            self.active_workers.fetch_sub(1, Ordering::SeqCst);
            self.tasks.lock().unwrap().remove(&task_id);
            return Err(TaskError::Internal(format!(
                "failed to spawn sqlite worker thread: {err}"
            )));
        }

        Ok(task_id)
    }

    pub fn ack_task(
        &self,
        caller: CallerContext,
        req: TaskAckRequest,
    ) -> Result<TaskAckResponse, TaskError> {
        let cur_gen = self.current_conn_generation();
        self.acl.validate_caller(&caller, cur_gen)?;

        let control = {
            let map = self.tasks.lock().unwrap();
            map.get(&req.task_id).cloned()
        };

        let Some(control) = control else {
            // Check tombstones to still enforce ACL rather than leaking task existence
            if let Some(tomb) = self.tombstones.lock().unwrap().get(&req.task_id) {
                if tomb.conn_id.is_some()
                    || tomb.owner.owner_id != caller.owner_id
                    || tomb.owner.window_label != caller.window_label
                {
                    return Err(TaskError::Forbidden("caller does not own task".into()));
                }
                return Err(TaskError::InvalidAck(
                    "task already reached terminal state".into(),
                ));
            }
            return Err(TaskError::NotFound(format!(
                "unknown task_id '{}'",
                req.task_id
            )));
        };

        if control.conn_id.is_some() {
            return Err(TaskError::Forbidden(
                "legacy task_ack cannot operate on query_v1 task".into(),
            ));
        }
        control.verify_owner(&caller)?;

        let in_flight = advance_ack_window(&control, req.ack_seq)?;

        Ok(TaskAckResponse {
            task_id: req.task_id,
            accepted_seq: req.ack_seq,
            in_flight,
        })
    }

    pub fn cancel_task(
        &self,
        caller: CallerContext,
        req: TaskCancelRequest,
    ) -> Result<CancelAck, TaskError> {
        let cur_gen = self.current_conn_generation();
        self.acl.validate_caller(&caller, cur_gen)?;

        let control = {
            let map = self.tasks.lock().unwrap();
            map.get(&req.task_id).cloned()
        };

        if let Some(control) = control {
            if control.conn_id.is_some() {
                return Err(TaskError::Forbidden(
                    "legacy task_cancel cannot operate on query_v1 task".into(),
                ));
            }
            control.verify_owner(&caller)?;
            let reason = req
                .reason
                .unwrap_or_else(|| "cancelled by caller".to_string());
            let state = control.request_cancel(reason);
            return Ok(CancelAck {
                task_id: req.task_id,
                state,
            });
        }

        if let Some(tomb) = self.tombstones.lock().unwrap().get(&req.task_id) {
            if tomb.conn_id.is_some()
                || tomb.owner.owner_id != caller.owner_id
                || tomb.owner.window_label != caller.window_label
                || tomb.owner.webview_label != caller.webview_label
                || tomb.owner.conn_generation != caller.conn_generation
            {
                return Err(TaskError::Forbidden("caller does not own task".into()));
            }
            return Ok(CancelAck {
                task_id: req.task_id,
                state: CancelState::AlreadyTerminal,
            });
        }

        Err(TaskError::NotFound(format!(
            "unknown task_id '{}'",
            req.task_id
        )))
    }

    pub fn start_query_v1(
        &self,
        caller: CallerContext,
        req: QueryRequest,
        sink: Arc<dyn QueryV1Sink>,
    ) -> Result<QueryV1StartResponse, ApiError> {
        if req.protocol_version != QUERY_PROTOCOL_VERSION {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                format!(
                    "unsupported query protocol version {} (expected {})",
                    req.protocol_version, QUERY_PROTOCOL_VERSION
                ),
            ));
        }
        if req.conn_id.trim().is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "conn_id must not be empty",
            ));
        }
        if req.page.limit == 0 {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "page.limit must be greater than zero",
            ));
        }
        if !req.read_only {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "query_v1 M0 SQLite path requires read_only=true",
            ));
        }

        let cur_gen = self.current_conn_generation();
        self.acl.validate_caller_v1(&caller, cur_gen)?;

        let sql = req.sql.trim().to_string();
        if sql.is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "SQL must not be empty",
            ));
        }
        DefaultSqlGuard
            .analyze(SqlGuardRequest {
                dialect: SqlDialect::Sqlite,
                sql: &sql,
                mode: SqlExecutionMode::ReadOnly,
                allow_multi_statement: false,
            })
            .map_err(ApiError::from)?;

        let max_rows = req
            .max_rows_per_chunk
            .unwrap_or(MAX_ROWS_PER_CHUNK)
            .clamp(1, MAX_ROWS_PER_CHUNK);
        let ack_timeout =
            Duration::from_millis(req.ack_timeout_ms.unwrap_or(DEFAULT_ACK_TIMEOUT_MS).max(50));

        let conn_id = req.conn_id.clone();
        let masking: Arc<dyn MaskingPolicy> = Arc::new(DefaultMaskingPolicy::new());
        let task_id = self
            .spawn_sqlite_task(
                caller,
                Some(conn_id.clone()),
                self.db_path.clone(),
                sql,
                max_rows,
                ack_timeout,
                WorkerProtocol::QueryV1 {
                    conn_id: conn_id.clone(),
                    sink,
                    masking,
                    row_limit: Some(u64::from(req.page.limit)),
                },
            )
            .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?;

        Ok(QueryV1StartResponse {
            protocol_version: QUERY_PROTOCOL_VERSION,
            task_id,
            conn_id,
            generation: cur_gen,
            max_in_flight: MAX_IN_FLIGHT,
            max_rows_per_chunk: max_rows,
            max_chunk_bytes: MAX_CHUNK_BYTES,
        })
    }

    /// Starts a `query_v1` stream routed through any registered `EngineDriver`
    /// (`Sqlite` / `Postgres` / `Mysql`) with default `DefaultMaskingPolicy`.
    pub fn start_query_v1_with_registry(
        &self,
        registry: &ConnectionRegistry,
        caller: CallerContext,
        req: QueryRequest,
        sink: Arc<dyn QueryV1Sink>,
    ) -> Result<QueryV1StartResponse, ApiError> {
        self.start_query_v1_with_registry_and_masking(
            registry,
            Arc::new(DefaultMaskingPolicy::new()),
            caller,
            req,
            sink,
        )
    }

    /// Starts a `query_v1` stream routed through a registered `EngineDriver` (`Sqlite` /
    /// `Postgres` / `Mysql`), enforcing `ConnectionRegistry` generation checks, dialect-exact
    /// fail-closed `DefaultSqlGuard`, `MaskingPolicy` on every emitted row, `page.limit` row cap,
    /// and engine-appropriate cancellation (`InterruptHandle` / `pg_cancel_backend` / `KILL QUERY`).
    pub fn start_query_v1_with_registry_and_masking(
        &self,
        registry: &ConnectionRegistry,
        masking: Arc<dyn MaskingPolicy>,
        caller: CallerContext,
        req: QueryRequest,
        sink: Arc<dyn QueryV1Sink>,
    ) -> Result<QueryV1StartResponse, ApiError> {
        if req.protocol_version != QUERY_PROTOCOL_VERSION {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                format!(
                    "unsupported query protocol version {} (expected {})",
                    req.protocol_version, QUERY_PROTOCOL_VERSION
                ),
            ));
        }
        if req.conn_id.trim().is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "conn_id must not be empty",
            ));
        }
        if req.page.limit == 0 {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "page.limit must be greater than zero",
            ));
        }
        if !req.read_only {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "query_v1 streaming endpoint requires read_only=true (use explicit capability mutation commands for writes)",
            ));
        }

        self.acl.validate_caller_identity_v1(&caller)?;

        let lease = ConnectionLease {
            conn_id: req.conn_id.clone(),
            generation: ConnectionGeneration(req.generation),
        };
        let driver = registry.driver_for_lease(&lease)?;

        let dialect = match driver.as_ref() {
            EngineDriver::Sqlite(_) => SqlDialect::Sqlite,
            EngineDriver::Postgres(_) => SqlDialect::Postgres,
            EngineDriver::Mysql(_) => SqlDialect::Mysql,
        };

        let sql = req.sql.trim().to_string();
        DefaultSqlGuard
            .analyze(SqlGuardRequest {
                dialect,
                sql: &sql,
                mode: SqlExecutionMode::ReadOnly,
                allow_multi_statement: false,
            })
            .map_err(ApiError::from)?;

        let max_rows = req
            .max_rows_per_chunk
            .unwrap_or(MAX_ROWS_PER_CHUNK)
            .clamp(1, MAX_ROWS_PER_CHUNK);
        let ack_timeout =
            Duration::from_millis(req.ack_timeout_ms.unwrap_or(DEFAULT_ACK_TIMEOUT_MS).max(50));
        let row_limit = Some(u64::from(req.page.limit));
        let conn_id = req.conn_id.clone();

        let task_id = match driver.as_ref() {
            EngineDriver::Sqlite(_) => {
                let db_path = driver.sqlite_db_path(&lease).map_err(ApiError::from)?;
                self.spawn_sqlite_task(
                    caller,
                    Some(conn_id.clone()),
                    db_path,
                    sql,
                    max_rows,
                    ack_timeout,
                    WorkerProtocol::QueryV1 {
                        conn_id: conn_id.clone(),
                        sink,
                        masking,
                        row_limit,
                    },
                )
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?
            }
            EngineDriver::Postgres(_) | EngineDriver::Mysql(_) => self
                .spawn_remote_query_v1_task(
                    caller,
                    lease,
                    driver,
                    sql,
                    max_rows,
                    ack_timeout,
                    WorkerProtocol::QueryV1 {
                        conn_id: conn_id.clone(),
                        sink,
                        masking,
                        row_limit,
                    },
                )
                .map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))?,
        };

        Ok(QueryV1StartResponse {
            protocol_version: QUERY_PROTOCOL_VERSION,
            task_id,
            conn_id,
            generation: req.generation,
            max_in_flight: MAX_IN_FLIGHT,
            max_rows_per_chunk: max_rows,
            max_chunk_bytes: MAX_CHUNK_BYTES,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_remote_query_v1_task(
        &self,
        caller: CallerContext,
        lease: ConnectionLease,
        driver: Arc<EngineDriver>,
        sql: String,
        max_rows: usize,
        ack_timeout: Duration,
        proto: WorkerProtocol,
    ) -> Result<String, TaskError> {
        let task_id = Uuid::new_v4().to_string();
        let control = Arc::new(TaskControl::new(
            task_id.clone(),
            caller,
            Some(lease.conn_id.clone()),
        ));

        {
            let mut map = self.tasks.lock().unwrap();
            map.insert(task_id.clone(), Arc::clone(&control));
        }

        let tasks_ref = Arc::clone(&self.tasks);
        let tombstones_ref = Arc::clone(&self.tombstones);
        let workers_ref = Arc::clone(&self.active_workers);
        let worker_control = Arc::clone(&control);
        let worker_task_id = task_id.clone();

        workers_ref.fetch_add(1, Ordering::SeqCst);

        let spawn_res = thread::Builder::new()
            .name(format!("rivet-remote-{}", &worker_task_id[..8]))
            .spawn(move || {
                run_remote_sql_worker(
                    lease,
                    driver,
                    sql,
                    max_rows,
                    ack_timeout,
                    worker_control.clone(),
                    proto,
                );

                let final_status = worker_control
                    .inner
                    .lock()
                    .unwrap()
                    .terminal_status
                    .unwrap_or(TerminalStatus::Failed);

                {
                    let mut map = tasks_ref.lock().unwrap();
                    map.remove(&worker_task_id);
                }
                {
                    let mut tombs = tombstones_ref.lock().unwrap();
                    if tombs.len() > 256 {
                        tombs.clear();
                    }
                    tombs.insert(
                        worker_task_id,
                        TaskTombstone {
                            owner: worker_control.owner.clone(),
                            conn_id: worker_control.conn_id.clone(),
                            _status: final_status,
                        },
                    );
                }
                workers_ref.fetch_sub(1, Ordering::SeqCst);
            });

        if let Err(e) = spawn_res {
            self.tasks.lock().unwrap().remove(&task_id);
            self.active_workers.fetch_sub(1, Ordering::SeqCst);
            return Err(TaskError::Internal(format!(
                "failed to spawn remote query worker thread: {e}"
            )));
        }

        Ok(task_id)
    }

    /// Cancels all active `query_v1` tasks bound to a specific `(conn_id, generation)` via InterruptHandle.
    pub fn cancel_connection_tasks(&self, conn_id: &str, generation: u64, reason: &str) -> usize {
        let targets: Vec<Arc<TaskControl>> = {
            let map = self.tasks.lock().unwrap();
            map.values()
                .filter(|c| {
                    c.conn_id.as_deref() == Some(conn_id) && c.owner.conn_generation == generation
                })
                .cloned()
                .collect()
        };
        let count = targets.len();
        for ctrl in targets {
            ctrl.request_cancel(reason.to_string());
        }
        count
    }

    pub fn ack_query_v1(
        &self,
        caller: CallerContext,
        req: QueryV1AckRequest,
    ) -> Result<QueryV1AckResponse, ApiError> {
        if req.protocol_version != QUERY_PROTOCOL_VERSION {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                format!(
                    "unsupported query protocol version {} (expected {})",
                    req.protocol_version, QUERY_PROTOCOL_VERSION
                ),
            ));
        }
        if req.conn_id.trim().is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "conn_id must not be empty",
            ));
        }

        self.acl.validate_caller_identity_v1(&caller)?;

        let control = {
            let map = self.tasks.lock().unwrap();
            map.get(&req.task_id).cloned()
        };

        let Some(control) = control else {
            if let Some(tomb) = self.tombstones.lock().unwrap().get(&req.task_id) {
                if tomb.owner.conn_generation != caller.conn_generation {
                    return Err(ApiError::new(
                        ErrorCode::StaleGeneration,
                        "stale connection generation",
                    ));
                }
                if tomb.conn_id.as_deref() != Some(req.conn_id.as_str())
                    || tomb.owner.owner_id != caller.owner_id
                    || tomb.owner.window_label != caller.window_label
                    || tomb.owner.webview_label != caller.webview_label
                {
                    return Err(ApiError::new(
                        ErrorCode::Forbidden,
                        "caller does not own task",
                    ));
                }
                return Err(ApiError::new(
                    ErrorCode::TaskTerminal,
                    "task already reached terminal state",
                ));
            }
            return Err(ApiError::new(
                ErrorCode::TaskNotFound,
                format!("unknown task_id '{}'", req.task_id),
            ));
        };

        control.verify_owner_v1(&caller, &req.conn_id)?;

        let in_flight = advance_ack_window(&control, req.ack_seq).map_err(|e| match e {
            TaskError::InvalidAck(msg) if msg.contains("cancelling or terminal") => {
                ApiError::new(ErrorCode::TaskTerminal, msg)
            }
            TaskError::InvalidAck(msg) => ApiError::new(ErrorCode::InvalidAck, msg),
            other => ApiError::new(ErrorCode::Internal, other.to_string()),
        })?;

        Ok(QueryV1AckResponse {
            protocol_version: QUERY_PROTOCOL_VERSION,
            task_id: req.task_id,
            accepted_seq: req.ack_seq,
            in_flight,
        })
    }

    pub fn cancel_query_v1(
        &self,
        caller: CallerContext,
        req: QueryV1CancelRequest,
    ) -> Result<QueryV1CancelAck, ApiError> {
        if req.protocol_version != QUERY_PROTOCOL_VERSION {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                format!(
                    "unsupported query protocol version {} (expected {})",
                    req.protocol_version, QUERY_PROTOCOL_VERSION
                ),
            ));
        }
        if req.conn_id.trim().is_empty() {
            return Err(ApiError::new(
                ErrorCode::InvalidRequest,
                "conn_id must not be empty",
            ));
        }

        self.acl.validate_caller_identity_v1(&caller)?;

        let control = {
            let map = self.tasks.lock().unwrap();
            map.get(&req.task_id).cloned()
        };

        if let Some(control) = control {
            control.verify_owner_v1(&caller, &req.conn_id)?;
            let reason = req
                .reason
                .unwrap_or_else(|| "cancelled by caller".to_string());
            let state = control.request_cancel(reason);
            return Ok(QueryV1CancelAck {
                protocol_version: QUERY_PROTOCOL_VERSION,
                task_id: req.task_id,
                state,
            });
        }

        if let Some(tomb) = self.tombstones.lock().unwrap().get(&req.task_id) {
            if tomb.owner.conn_generation != caller.conn_generation {
                return Err(ApiError::new(
                    ErrorCode::StaleGeneration,
                    "stale connection generation",
                ));
            }
            if tomb.conn_id.as_deref() != Some(req.conn_id.as_str())
                || tomb.owner.owner_id != caller.owner_id
                || tomb.owner.window_label != caller.window_label
                || tomb.owner.webview_label != caller.webview_label
            {
                return Err(ApiError::new(
                    ErrorCode::Forbidden,
                    "caller does not own task",
                ));
            }
            return Ok(QueryV1CancelAck {
                protocol_version: QUERY_PROTOCOL_VERSION,
                task_id: req.task_id,
                state: CancelState::AlreadyTerminal,
            });
        }

        Err(ApiError::new(
            ErrorCode::TaskNotFound,
            format!("unknown task_id '{}'", req.task_id),
        ))
    }

    /// Cancels all active tasks belonging to a destroyed window / WebView.
    pub fn cancel_window_tasks(&self, window_label: &str) -> usize {
        let targets: Vec<Arc<TaskControl>> = {
            let map = self.tasks.lock().unwrap();
            map.values()
                .filter(|c| c.owner.window_label == window_label)
                .cloned()
                .collect()
        };
        let count = targets.len();
        for ctrl in targets {
            ctrl.request_cancel(format!("window '{window_label}' destroyed"));
        }
        count
    }

    /// Helper for tests: waits until all active workers finish cleanup.
    pub fn wait_until_idle(&self, timeout: Duration) -> bool {
        let start = Instant::now();
        while start.elapsed() < timeout {
            if self.active_worker_count() == 0 && self.active_task_count() == 0 {
                return true;
            }
            thread::sleep(Duration::from_millis(10));
        }
        self.active_worker_count() == 0 && self.active_task_count() == 0
    }
}

fn is_single_readonly_select(sql: &str) -> bool {
    // Reject semicolons outside string literals (except optional single trailing semicolon)
    let mut in_single = false;
    let mut in_double = false;
    let chars: Vec<char> = sql.chars().collect();
    let mut i = 0;
    let mut non_trailing_semi = false;
    while i < chars.len() {
        let c = chars[i];
        if c == '\'' && !in_double {
            if in_single && i + 1 < chars.len() && chars[i + 1] == '\'' {
                i += 2;
                continue;
            }
            in_single = !in_single;
        } else if c == '"' && !in_single {
            in_double = !in_double;
        } else if c == ';' && !in_single && !in_double {
            let rest: String = chars[i + 1..].iter().collect();
            if !rest.trim().is_empty() {
                non_trailing_semi = true;
                break;
            }
        }
        i += 1;
    }
    if non_trailing_semi {
        return false;
    }

    let upper = sql.trim_start().to_ascii_uppercase();
    if !(upper.starts_with("SELECT ")
        || upper.starts_with("SELECT\n")
        || upper.starts_with("WITH "))
    {
        return false;
    }
    for kw in [
        "INSERT ",
        "UPDATE ",
        "DELETE ",
        "DROP ",
        "ALTER ",
        "TRUNCATE ",
        "ATTACH ",
        "DETACH ",
        "PRAGMA ",
    ] {
        if upper.contains(kw) {
            return false;
        }
    }
    true
}

fn advance_ack_window(control: &TaskControl, ack_seq: u64) -> Result<u64, TaskError> {
    let mut guard = control.inner.lock().unwrap();
    if guard.terminal_emitted || guard.cancel_requested {
        return Err(TaskError::InvalidAck(
            "task is cancelling or terminal".into(),
        ));
    }

    // Reject duplicate ACK (ack_seq < next_expected_ack) without increasing credits
    if ack_seq < guard.next_expected_ack {
        return Err(TaskError::InvalidAck(format!(
            "duplicate or stale ack_seq {} (next_expected_ack={})",
            ack_seq, guard.next_expected_ack
        )));
    }

    // Reject ahead / forged ACK (ack_seq >= next_sent_seq) without increasing credits
    if ack_seq >= guard.next_sent_seq {
        return Err(TaskError::InvalidAck(format!(
            "ahead/forged ack_seq {} exceeds last sent seq (next_sent_seq={})",
            ack_seq, guard.next_sent_seq
        )));
    }

    // Valid cumulative in-order ACK advances window cleanly
    guard.next_expected_ack = ack_seq + 1;
    let in_flight = guard.in_flight();
    control.cond.notify_all();
    Ok(in_flight)
}

fn collect_sqlite_declared_types(conn: &Connection, sql: &str) -> HashMap<String, String> {
    crate::drivers::sqlite::collect_sqlite_declared_types_for_sql(conn, sql)
}

fn run_sqlite_worker(
    db_path: PathBuf,
    sql: String,
    max_rows_per_chunk: usize,
    ack_timeout: Duration,
    control: Arc<TaskControl>,
    proto: WorkerProtocol,
) {
    let mut total_rows: u64 = 0;
    let mut total_chunks: u64 = 0;

    // 1. Open dedicated SQLite Connection exclusively on this worker OS thread
    let conn = match open_readonly_worker_conn(&db_path) {
        Ok(c) => c,
        Err(e) => {
            control.emit_terminal_once(
                &proto,
                TerminalStatus::Failed,
                0,
                0,
                Some(format!("failed to open sqlite readonly connection: {e}")),
            );
            return;
        }
    };

    // Register InterruptHandle; check if already cancelled before connection finished opening
    {
        let mut guard = control.inner.lock().unwrap();
        let handle = conn.get_interrupt_handle();
        if guard.cancel_requested {
            let reason = guard.cancel_reason.clone();
            drop(guard);
            drop(conn);
            control.emit_terminal_once(&proto, TerminalStatus::Cancelled, 0, 0, reason);
            return;
        }
        guard.interrupt_handle = Some(handle);
    }

    let decl_by_col = match proto {
        WorkerProtocol::Legacy(_) => HashMap::new(),
        WorkerProtocol::QueryV1 { .. } => collect_sqlite_declared_types(&conn, &sql),
    };

    // 2. Prepare & execute query
    let mut stmt = match conn.prepare(&sql) {
        Ok(s) => s,
        Err(e) => {
            let (status, reason) = classify_sqlite_error(&control, e);
            control.emit_terminal_once(&proto, status, 0, 0, Some(reason));
            return;
        }
    };

    let col_count = stmt.column_count();
    let columns: Vec<String> = (0..col_count)
        .map(|idx| stmt.column_name(idx).unwrap_or("col").to_string())
        .collect();
    let col_decls: Vec<Option<String>> = columns
        .iter()
        .map(|name| decl_by_col.get(name).cloned())
        .collect();

    let mut rows_iter = match stmt.query([]) {
        Ok(r) => r,
        Err(e) => {
            let (status, reason) = classify_sqlite_error(&control, e);
            control.emit_terminal_once(&proto, status, 0, 0, Some(reason));
            return;
        }
    };

    // Overhead estimate for Chunk JSON envelope excluding rows
    let base_overhead_bytes = match &proto {
        WorkerProtocol::Legacy(_) => serde_json::to_vec(&StreamEvent::Chunk {
            task_id: control.task_id.clone(),
            conn_generation: control.owner.conn_generation,
            seq: u64::MAX,
            columns: columns.clone(),
            rows: Vec::new(),
            byte_size: MAX_CHUNK_BYTES,
        }),
        WorkerProtocol::QueryV1 { conn_id, .. } => serde_json::to_vec(&QueryStreamEventV1::Chunk {
            protocol_version: QUERY_PROTOCOL_VERSION,
            task_id: control.task_id.clone(),
            conn_id: conn_id.clone(),
            conn_generation: control.owner.conn_generation,
            seq: u64::MAX,
            columns: columns.clone(),
            rows: Vec::new(),
            byte_size: MAX_CHUNK_BYTES,
        }),
    }
    .map(|b| b.len())
    .unwrap_or(512)
        + 64;

    let mut batch = ChunkBatch::new_for(&proto, max_rows_per_chunk);
    let mut batch_est_bytes: usize = base_overhead_bytes;

    // 3. Stream rows with strict credit gate & <= 256 KiB chunk cap
    loop {
        if control.inner.lock().unwrap().cancel_requested {
            let reason = control.inner.lock().unwrap().cancel_reason.clone();
            drop(rows_iter);
            drop(stmt);
            drop(conn);
            control.emit_terminal_once(
                &proto,
                TerminalStatus::Cancelled,
                total_rows,
                total_chunks,
                reason,
            );
            return;
        }

        // Wait for credit BEFORE reading next batch so pausing ACK freezes rows_read & RSS!
        if batch.is_empty() {
            if let Err((status, reason)) = wait_for_credit(&control, ack_timeout) {
                drop(rows_iter);
                drop(stmt);
                drop(conn);
                control.emit_terminal_once(&proto, status, total_rows, total_chunks, Some(reason));
                return;
            }
        }

        match rows_iter.next() {
            Ok(Some(row)) => {
                let cells = match &proto {
                    WorkerProtocol::Legacy(_) => {
                        let mut v = Vec::with_capacity(col_count);
                        for idx in 0..col_count {
                            match row.get_ref(idx) {
                                Ok(vr) => v.push(value_ref_to_envelope(vr)),
                                Err(e) => {
                                    let (status, reason) = classify_sqlite_error(&control, e);
                                    drop(rows_iter);
                                    drop(stmt);
                                    drop(conn);
                                    control.emit_terminal_once(
                                        &proto,
                                        status,
                                        total_rows,
                                        total_chunks,
                                        Some(reason),
                                    );
                                    return;
                                }
                            }
                        }
                        RowCells::Legacy(v)
                    }
                    WorkerProtocol::QueryV1 {
                        conn_id, masking, ..
                    } => {
                        let mut v = Vec::with_capacity(col_count);
                        for (idx, decl) in col_decls.iter().enumerate() {
                            match row.get_ref(idx) {
                                Ok(vr) => v.push(value_ref_to_envelope_v2(vr, decl.as_deref())),
                                Err(e) => {
                                    let (status, reason) = classify_sqlite_error(&control, e);
                                    drop(rows_iter);
                                    drop(stmt);
                                    drop(conn);
                                    control.emit_terminal_once(
                                        &proto,
                                        status,
                                        total_rows,
                                        total_chunks,
                                        Some(reason),
                                    );
                                    return;
                                }
                            }
                        }
                        let col_metas: Vec<ColumnMeta> = columns
                            .iter()
                            .zip(col_decls.iter())
                            .map(|(name, decl)| ColumnMeta {
                                name: name.clone(),
                                data_type: decl.clone().unwrap_or_else(|| "TEXT".into()),
                                nullable: true,
                                is_primary_key: false,
                            })
                            .collect();
                        let mask_ctx = MaskingContext {
                            conn_id: conn_id.clone(),
                            table_name: None,
                            row_key: None,
                            owner_id: control.owner.owner_id.clone(),
                            action: MaskAction::SqlResult,
                            reveal_token: None,
                            export_unmasked_authorized: false,
                        };
                        let masked = match masking.apply(
                            &mask_ctx,
                            OwnedRow {
                                columns: col_metas,
                                cells: v,
                            },
                        ) {
                            Ok(r) => r.cells,
                            Err(e) => {
                                drop(rows_iter);
                                drop(stmt);
                                drop(conn);
                                control.emit_terminal_once(
                                    &proto,
                                    TerminalStatus::Failed,
                                    total_rows,
                                    total_chunks,
                                    Some(e.to_string()),
                                );
                                return;
                            }
                        };
                        RowCells::QueryV1(masked)
                    }
                };
                let read_so_far = control.rows_read.fetch_add(1, Ordering::SeqCst) + 1;
                let row_limit = match &proto {
                    WorkerProtocol::Legacy(_) => None,
                    WorkerProtocol::QueryV1 { row_limit, .. } => *row_limit,
                };

                let row_bytes = cells.encoded_len();

                // Flush before appending if adding this row would breach 256 KiB limit
                if !batch.is_empty() && (batch_est_bytes + row_bytes > MAX_CHUNK_BYTES) {
                    if let Err((status, reason)) = flush_chunk(
                        &control,
                        &proto,
                        &columns,
                        &mut batch,
                        &mut total_rows,
                        &mut total_chunks,
                    ) {
                        drop(rows_iter);
                        drop(stmt);
                        drop(conn);
                        control.emit_terminal_once(
                            &proto,
                            status,
                            total_rows,
                            total_chunks,
                            Some(reason),
                        );
                        return;
                    }
                    batch_est_bytes = base_overhead_bytes;
                    // Re-check credit before starting the next batch
                    if let Err((status, reason)) = wait_for_credit(&control, ack_timeout) {
                        drop(rows_iter);
                        drop(stmt);
                        drop(conn);
                        control.emit_terminal_once(
                            &proto,
                            status,
                            total_rows,
                            total_chunks,
                            Some(reason),
                        );
                        return;
                    }
                }

                batch.push(cells);
                batch_est_bytes += row_bytes;

                if batch.len() >= max_rows_per_chunk {
                    if let Err((status, reason)) = flush_chunk(
                        &control,
                        &proto,
                        &columns,
                        &mut batch,
                        &mut total_rows,
                        &mut total_chunks,
                    ) {
                        drop(rows_iter);
                        drop(stmt);
                        drop(conn);
                        control.emit_terminal_once(
                            &proto,
                            status,
                            total_rows,
                            total_chunks,
                            Some(reason),
                        );
                        return;
                    }
                    batch_est_bytes = base_overhead_bytes;
                }

                // Honor explicit `page.limit` row cap cleanly for `query_v1`
                if let Some(limit) = row_limit {
                    if read_so_far >= limit {
                        if !batch.is_empty() {
                            if let Err((status, reason)) = flush_chunk(
                                &control,
                                &proto,
                                &columns,
                                &mut batch,
                                &mut total_rows,
                                &mut total_chunks,
                            ) {
                                drop(rows_iter);
                                drop(stmt);
                                drop(conn);
                                control.emit_terminal_once(
                                    &proto,
                                    status,
                                    total_rows,
                                    total_chunks,
                                    Some(reason),
                                );
                                return;
                            }
                        }
                        drop(rows_iter);
                        drop(stmt);
                        drop(conn);
                        control.emit_terminal_once(
                            &proto,
                            TerminalStatus::Completed,
                            total_rows,
                            total_chunks,
                            None,
                        );
                        return;
                    }
                }
            }
            Ok(None) => {
                if !batch.is_empty() {
                    if let Err((status, reason)) = flush_chunk(
                        &control,
                        &proto,
                        &columns,
                        &mut batch,
                        &mut total_rows,
                        &mut total_chunks,
                    ) {
                        drop(rows_iter);
                        drop(stmt);
                        drop(conn);
                        control.emit_terminal_once(
                            &proto,
                            status,
                            total_rows,
                            total_chunks,
                            Some(reason),
                        );
                        return;
                    }
                }
                drop(rows_iter);
                drop(stmt);
                drop(conn);
                control.emit_terminal_once(
                    &proto,
                    TerminalStatus::Completed,
                    total_rows,
                    total_chunks,
                    None,
                );
                return;
            }
            Err(e) => {
                let (status, reason) = classify_sqlite_error(&control, e);
                drop(rows_iter);
                drop(stmt);
                drop(conn);
                control.emit_terminal_once(&proto, status, total_rows, total_chunks, Some(reason));
                return;
            }
        }
    }
}

fn wait_for_credit(
    control: &TaskControl,
    ack_timeout: Duration,
) -> Result<(), (TerminalStatus, String)> {
    let mut guard = control.inner.lock().unwrap();
    let deadline = Instant::now() + ack_timeout;
    while guard.in_flight() >= MAX_IN_FLIGHT {
        if guard.cancel_requested {
            return Err((
                TerminalStatus::Cancelled,
                guard
                    .cancel_reason
                    .clone()
                    .unwrap_or_else(|| "cancelled while waiting for ack".into()),
            ));
        }
        let now = Instant::now();
        if now >= deadline {
            guard.cancel_requested = true;
            guard.cancel_reason = Some(format!(
                "ack timeout after {} ms with {} chunks in flight",
                ack_timeout.as_millis(),
                guard.in_flight()
            ));
            return Err((
                TerminalStatus::Cancelled,
                guard.cancel_reason.clone().unwrap(),
            ));
        }
        let rem = deadline.saturating_duration_since(now);
        let (new_guard, _) = control.cond.wait_timeout(guard, rem).unwrap();
        guard = new_guard;
    }
    if guard.cancel_requested {
        return Err((
            TerminalStatus::Cancelled,
            guard
                .cancel_reason
                .clone()
                .unwrap_or_else(|| "cancelled".into()),
        ));
    }
    Ok(())
}

fn flush_chunk(
    control: &TaskControl,
    proto: &WorkerProtocol,
    columns: &[String],
    batch: &mut ChunkBatch,
    total_rows: &mut u64,
    total_chunks: &mut u64,
) -> Result<(), (TerminalStatus, String)> {
    let seq = {
        let mut guard = control.inner.lock().unwrap();
        if guard.cancel_requested {
            return Err((
                TerminalStatus::Cancelled,
                guard
                    .cancel_reason
                    .clone()
                    .unwrap_or_else(|| "cancelled before chunk dispatch".into()),
            ));
        }
        let s = guard.next_sent_seq;
        guard.next_sent_seq += 1;
        s
    };

    let (row_len, send_res) = match (proto, batch) {
        (WorkerProtocol::Legacy(sink), ChunkBatch::Legacy(batch_rows)) => {
            let rows = std::mem::take(batch_rows);
            let row_len = rows.len() as u64;
            let mut event = StreamEvent::Chunk {
                task_id: control.task_id.clone(),
                conn_generation: control.owner.conn_generation,
                seq,
                columns: columns.to_vec(),
                rows,
                byte_size: 0,
            };
            let serialized_len = serde_json::to_vec(&event).map(|b| b.len()).unwrap_or(0);
            if let StreamEvent::Chunk {
                ref mut byte_size, ..
            } = event
            {
                *byte_size = serialized_len;
            }
            let final_len = serde_json::to_vec(&event)
                .map(|b| b.len())
                .unwrap_or(serialized_len);
            if final_len > MAX_CHUNK_BYTES {
                return Err((
                    TerminalStatus::Failed,
                    format!("chunk seq {seq} exceeded 256 KiB bound ({final_len} bytes)"),
                ));
            }
            (row_len, sink.send(event))
        }
        (WorkerProtocol::QueryV1 { conn_id, sink, .. }, ChunkBatch::QueryV1(batch_rows)) => {
            let rows = std::mem::take(batch_rows);
            let row_len = rows.len() as u64;
            let mut event = QueryStreamEventV1::Chunk {
                protocol_version: QUERY_PROTOCOL_VERSION,
                task_id: control.task_id.clone(),
                conn_id: conn_id.clone(),
                conn_generation: control.owner.conn_generation,
                seq,
                columns: columns.to_vec(),
                rows,
                byte_size: 0,
            };
            let serialized_len = serde_json::to_vec(&event).map(|b| b.len()).unwrap_or(0);
            if let QueryStreamEventV1::Chunk {
                ref mut byte_size, ..
            } = event
            {
                *byte_size = serialized_len;
            }
            let final_len = serde_json::to_vec(&event)
                .map(|b| b.len())
                .unwrap_or(serialized_len);
            if final_len > MAX_CHUNK_BYTES {
                return Err((
                    TerminalStatus::Failed,
                    format!("chunk seq {seq} exceeded 256 KiB bound ({final_len} bytes)"),
                ));
            }
            (row_len, sink.send(event))
        }
        _ => unreachable!("worker protocol and chunk batch variant mismatch"),
    };

    if let Err(send_err) = send_res {
        let mut guard = control.inner.lock().unwrap();
        guard.cancel_requested = true;
        guard.cancel_reason = Some(format!("channel send failed: {send_err}"));
        return Err((
            TerminalStatus::Cancelled,
            format!("channel send failed: {send_err}"),
        ));
    }

    *total_rows += row_len;
    *total_chunks += 1;
    Ok(())
}

fn classify_sqlite_error(control: &TaskControl, err: rusqlite::Error) -> (TerminalStatus, String) {
    let guard = control.inner.lock().unwrap();
    if guard.cancel_requested {
        return (
            TerminalStatus::Cancelled,
            guard
                .cancel_reason
                .clone()
                .unwrap_or_else(|| "interrupted by cancel".into()),
        );
    }
    if matches!(
        err,
        rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error {
                code: rusqlite::ErrorCode::OperationInterrupted,
                ..
            },
            _
        )
    ) {
        return (
            TerminalStatus::Cancelled,
            "sqlite operation interrupted".into(),
        );
    }
    (TerminalStatus::Failed, format!("sqlite error: {err}"))
}

fn run_remote_sql_worker(
    lease: ConnectionLease,
    driver: Arc<EngineDriver>,
    sql: String,
    max_rows_per_chunk: usize,
    ack_timeout: Duration,
    control: Arc<TaskControl>,
    proto: WorkerProtocol,
) {
    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            control.emit_terminal_once(
                &proto,
                TerminalStatus::Failed,
                0,
                0,
                Some(format!("failed to initialize remote query runtime: {e}")),
            );
            return;
        }
    };

    let (conn_id, masking, row_limit) = match &proto {
        WorkerProtocol::QueryV1 {
            conn_id,
            masking,
            row_limit,
            ..
        } => (conn_id.clone(), Arc::clone(masking), *row_limit),
        WorkerProtocol::Legacy(_) => unreachable!("remote worker is query_v1 only"),
    };

    let mut total_rows: u64 = 0;
    let mut total_chunks: u64 = 0;
    let mut batch = ChunkBatch::new_for(&proto, max_rows_per_chunk);
    let mut columns_seen: Vec<String> = Vec::new();
    let mut batch_est_bytes: usize = 512;
    let mut base_overhead_bytes: usize = 512;
    let mut stop_terminal: Option<(TerminalStatus, Option<String>)> = None;

    let rt_handle = rt.handle().clone();

    rt.block_on(async {
        let mut handle_row = |cols: &[String],
                              cells: Vec<ValueEnvelopeV2>|
         -> Result<(), crate::drivers::error::DriverError> {
            if control.inner.lock().unwrap().cancel_requested {
                let reason = control.inner.lock().unwrap().cancel_reason.clone();
                stop_terminal = Some((TerminalStatus::Cancelled, reason));
                return Err(crate::drivers::error::DriverError::Internal(
                    "cancelled".into(),
                ));
            }

            if columns_seen.is_empty() && !cols.is_empty() {
                columns_seen = cols.to_vec();
                base_overhead_bytes = serde_json::to_vec(&QueryStreamEventV1::Chunk {
                    protocol_version: QUERY_PROTOCOL_VERSION,
                    task_id: control.task_id.clone(),
                    conn_id: conn_id.clone(),
                    conn_generation: control.owner.conn_generation,
                    seq: u64::MAX,
                    columns: columns_seen.clone(),
                    rows: Vec::new(),
                    byte_size: MAX_CHUNK_BYTES,
                })
                .map(|b| b.len())
                .unwrap_or(512)
                    + 64;
                batch_est_bytes = base_overhead_bytes;
            }

            if batch.is_empty() {
                if let Err((status, reason)) = wait_for_credit(&control, ack_timeout) {
                    stop_terminal = Some((status, Some(reason)));
                    return Err(crate::drivers::error::DriverError::Internal(
                        "backpressure stop".into(),
                    ));
                }
            }

            let col_metas: Vec<ColumnMeta> = columns_seen
                .iter()
                .map(|name| ColumnMeta {
                    name: name.clone(),
                    data_type: "TEXT".into(),
                    nullable: true,
                    is_primary_key: false,
                })
                .collect();
            let mask_ctx = MaskingContext {
                conn_id: conn_id.clone(),
                table_name: None,
                row_key: None,
                owner_id: control.owner.owner_id.clone(),
                action: MaskAction::SqlResult,
                reveal_token: None,
                export_unmasked_authorized: false,
            };
            let masked = masking
                .apply(
                    &mask_ctx,
                    OwnedRow {
                        columns: col_metas,
                        cells,
                    },
                )
                .map_err(|e| crate::drivers::error::DriverError::Internal(e.to_string()))?
                .cells;

            let row_cells = RowCells::QueryV1(masked);
            let read_so_far = control.rows_read.fetch_add(1, Ordering::SeqCst) + 1;
            let row_bytes = row_cells.encoded_len();

            if !batch.is_empty() && (batch_est_bytes + row_bytes > MAX_CHUNK_BYTES) {
                if let Err((status, reason)) = flush_chunk(
                    &control,
                    &proto,
                    &columns_seen,
                    &mut batch,
                    &mut total_rows,
                    &mut total_chunks,
                ) {
                    stop_terminal = Some((status, Some(reason)));
                    return Err(crate::drivers::error::DriverError::Internal(
                        "flush stop".into(),
                    ));
                }
                batch_est_bytes = base_overhead_bytes;
                if let Err((status, reason)) = wait_for_credit(&control, ack_timeout) {
                    stop_terminal = Some((status, Some(reason)));
                    return Err(crate::drivers::error::DriverError::Internal(
                        "backpressure stop".into(),
                    ));
                }
            }

            batch.push(row_cells);
            batch_est_bytes += row_bytes;

            if batch.len() >= max_rows_per_chunk {
                if let Err((status, reason)) = flush_chunk(
                    &control,
                    &proto,
                    &columns_seen,
                    &mut batch,
                    &mut total_rows,
                    &mut total_chunks,
                ) {
                    stop_terminal = Some((status, Some(reason)));
                    return Err(crate::drivers::error::DriverError::Internal(
                        "flush stop".into(),
                    ));
                }
                batch_est_bytes = base_overhead_bytes;
            }

            if let Some(limit) = row_limit {
                if read_so_far >= limit {
                    stop_terminal = Some((TerminalStatus::Completed, None));
                    return Err(crate::drivers::error::DriverError::Internal(
                        "row limit reached".into(),
                    ));
                }
            }
            Ok(())
        };

        let exec_res = match driver.as_ref() {
            EngineDriver::Postgres(pg) => {
                match pg.begin_query_session(&lease, &control.task_id).await {
                    Ok(session) => {
                        let target = session.cancel_target().clone();
                        let drv = Arc::clone(&driver);
                        let lse = lease.clone();
                        let h = rt_handle.clone();
                        {
                            let mut guard = control.inner.lock().unwrap();
                            if guard.cancel_requested {
                                let reason = guard.cancel_reason.clone();
                                drop(guard);
                                drop(session);
                                control.emit_terminal_once(
                                    &proto,
                                    TerminalStatus::Cancelled,
                                    total_rows,
                                    total_chunks,
                                    reason,
                                );
                                return;
                            }
                            guard.cancel_hook = Some(Arc::new(move || {
                                if let EngineDriver::Postgres(p) = drv.as_ref() {
                                    let l = lse.clone();
                                    let t = target.clone();
                                    let drv_inner = Arc::clone(&drv);
                                    h.spawn(async move {
                                        if let EngineDriver::Postgres(p2) = drv_inner.as_ref() {
                                            if let Err(err) = p2.cancel_backend(&l, &t).await {
                                                eprintln!(
                                                    "[rivet] postgres cancel_backend failed for task {}: {}",
                                                    t.task_id,
                                                    crate::security::audit::redact_log_message(&err.to_string())
                                                );
                                            }
                                        }
                                    });
                                    let _ = p;
                                }
                            }));
                        }
                        session.execute_readonly_stream(&sql, &mut handle_row).await
                    }
                    Err(e) => Err(e),
                }
            }
            EngineDriver::Mysql(my) => match my.begin_query_session(&lease, &control.task_id).await
            {
                Ok(session) => {
                    let target = session.cancel_target().clone();
                    let drv = Arc::clone(&driver);
                    let lse = lease.clone();
                    let h = rt_handle.clone();
                    {
                        let mut guard = control.inner.lock().unwrap();
                        if guard.cancel_requested {
                            let reason = guard.cancel_reason.clone();
                            drop(guard);
                            drop(session);
                            control.emit_terminal_once(
                                &proto,
                                TerminalStatus::Cancelled,
                                total_rows,
                                total_chunks,
                                reason,
                            );
                            return;
                        }
                        guard.cancel_hook = Some(Arc::new(move || {
                            let l = lse.clone();
                            let t = target.clone();
                            let drv_inner = Arc::clone(&drv);
                            h.spawn(async move {
                                if let EngineDriver::Mysql(m2) = drv_inner.as_ref() {
                                    if let Err(err) = m2.kill_query_backend(&l, &t).await {
                                        eprintln!(
                                            "[rivet] mysql kill_query_backend failed for task {}: {}",
                                            t.task_id,
                                            crate::security::audit::redact_log_message(&err.to_string())
                                        );
                                    }
                                }
                            });
                        }));
                    }
                    session.execute_readonly_stream(&sql, &mut handle_row).await
                }
                Err(e) => Err(e),
            },
            EngineDriver::Sqlite(_) => unreachable!("SQLite handled by dedicated OS worker"),
        };

        // Flush any remaining rows when completed normally or stopped by row_limit
        let completed_ok =
            exec_res.is_ok() || matches!(stop_terminal, Some((TerminalStatus::Completed, _)));
        if completed_ok && !batch.is_empty() {
            if let Err((status, reason)) = flush_chunk(
                &control,
                &proto,
                &columns_seen,
                &mut batch,
                &mut total_rows,
                &mut total_chunks,
            ) {
                stop_terminal = Some((status, Some(reason)));
            }
        }

        if let Some((status, reason)) = stop_terminal {
            control.emit_terminal_once(&proto, status, total_rows, total_chunks, reason);
        } else {
            match exec_res {
                Ok(_) => {
                    control.emit_terminal_once(
                        &proto,
                        TerminalStatus::Completed,
                        total_rows,
                        total_chunks,
                        None,
                    );
                }
                Err(e) => {
                    let guard = control.inner.lock().unwrap();
                    let (status, reason) = if guard.cancel_requested {
                        (
                            TerminalStatus::Cancelled,
                            guard
                                .cancel_reason
                                .clone()
                                .or_else(|| Some("cancelled".into())),
                        )
                    } else {
                        (TerminalStatus::Failed, Some(e.to_string()))
                    };
                    drop(guard);
                    control.emit_terminal_once(&proto, status, total_rows, total_chunks, reason);
                }
            }
        }
    });
}
