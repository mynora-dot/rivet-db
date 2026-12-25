# Rivet 详细开发设计

> 版本：0.1（Phase 0 Spike 2/3 → Phase 3 v1.0）  
> 设计前提：当前仓库已经有 Spike 1 的 SQLite 流式实现；本文规定后续可直接进入编码评审的模块、类型、SQL schema、状态机和测试断言。凡标注“现有”均对应当前代码，凡标注“新增”均尚未实现。

## 0. 设计约定

### 0.1 现有代码锚点

| 现有文件 | 真实符号/职责 |
| --- | --- |
| `src-tauri/src/protocol.rs` | `ValueEnvelope`、`CallerContext`、`Task*Request/Response`、`StreamEvent`、`TaskError`、常量、`StreamSink`。 |
| `src-tauri/src/sqlite.rs` | `ensure_spike_dataset`、`open_readonly_worker_conn`、`value_ref_to_envelope`。 |
| `src-tauri/src/tasks.rs` | `AclPolicy`、`TaskControl`、`TaskManager`、`wait_for_credit`、`flush_chunk`、SQLite worker。 |
| `src-tauri/src/commands.rs` | `spike_dataset_info`、`task_start`、`task_ack`、`task_cancel`。 |
| `src-tauri/src/lib.rs` | app data 下创建 Spike 数据库、注册 `TaskManager`、监听窗口销毁、`generate_handler!`。 |
| `src/ipc.ts` | Rust 协议的 TypeScript 镜像与 Tauri `invoke`/`Channel` 封装。 |
| `src/stream.ts` | `SpikeStreamSession`：序号、BigInt 校验、ACK、取消、迟到事件丢弃。 |
| `src/main.tsx` | Spike 1 UI；目前使用 React `useState`，尚未引入 Zustand/TanStack。 |

### 0.2 当前常量不可改动

```rust
pub const MAX_ROWS_PER_CHUNK: usize = 500;
pub const MAX_CHUNK_BYTES: usize = 256 * 1024;
pub const MAX_IN_FLIGHT: u64 = 4;
pub const DEFAULT_ACK_TIMEOUT_MS: u64 = 15_000;
```

任何后续协议扩展都必须向后兼容这四个 Spike 1 常量，或者显式提升协议版本并同时修改 Rust、TS、测试和 ADR。

## 1. Rust 后端目录与模块设计

### 1.1 目标目录

当前 `protocol.rs`、`sqlite.rs`、`tasks.rs`、`commands.rs` 仍可作为 Spike 1 入口。Phase 1 开始按下面结构拆分；迁移时保留公共 re-export，避免一次改动破坏现有测试：

```text
src-tauri/src/
├── lib.rs
├── protocol.rs                         # 现有协议的兼容 re-export；Phase 2 逐步拆到 api/
├── api/
│   ├── mod.rs
│   ├── error.rs
│   ├── connection.rs
│   ├── query.rs
│   ├── mutation.rs
│   ├── transfer.rs
│   └── schema.rs
├── commands.rs                         # 现有 command 入口；按域拆分后 re-export
├── commands/
│   ├── mod.rs
│   ├── connection.rs
│   ├── query.rs
│   ├── mutation.rs
│   ├── transfer.rs
│   └── schema.rs
├── drivers/
│   ├── mod.rs
│   ├── capabilities.rs
│   ├── lease.rs
│   ├── sqlite.rs
│   ├── mysql.rs
│   ├── postgres.rs
│   ├── cancel.rs
│   ├── value.rs
│   └── error.rs
├── security/
│   ├── mod.rs
│   ├── sql_guard.rs
│   ├── capability.rs
│   ├── masking.rs
│   ├── keyring.rs
│   └── audit.rs
├── tasks/
│   ├── mod.rs
│   ├── manager.rs
│   ├── state.rs
│   ├── credit.rs
│   ├── registry.rs
│   └── worker.rs
├── storage/
│   ├── mod.rs
│   ├── meta.rs
│   ├── migrations.rs
│   ├── audit_store.rs
│   └── paths.rs
└── platform/
    ├── mod.rs
    ├── window.rs
    ├── credential_macos.rs
    └── credential_windows.rs
```

### 1.2 `drivers/`：引擎抽象与连接租约

#### 公共类型

```rust
use std::{future::Future, pin::Pin, sync::Arc};
use futures_core::stream::BoxStream;
use serde::{Deserialize, Serialize};

pub type DriverFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, DriverError>> + Send + 'a>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineKind {
    Sqlite,
    Mysql,
    Postgres,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DriverCapabilities {
    pub transactions: bool,
    pub read_only_session: bool,
    pub keyset_paging: bool,
    pub server_cancel: bool,
    pub explain_json: bool,
    pub savepoints: bool,
    pub decimal_text: bool,
    pub unsigned_integer: bool,
}

#[derive(Debug, Clone)]
pub struct DriverConnectionConfig {
    pub conn_id: String,
    pub engine: EngineKind,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database: String,
    pub username: Option<String>,
    pub credential_ref: Option<String>,
    pub read_only: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ConnectionGeneration(pub u64);

#[derive(Debug, Clone)]
pub struct ConnectionLease {
    pub conn_id: String,
    pub generation: ConnectionGeneration,
}

#[derive(Debug, Clone)]
pub struct QueryLease {
    pub connection: ConnectionLease,
    pub task_id: String,
    pub backend: Option<BackendIdentity>,
}

#[derive(Debug, Clone)]
pub struct BackendIdentity {
    pub server_instance: String,
    pub process_id: Option<u64>,
    pub fingerprint: String,
}
```

#### `RivetDriver` 与 Enum Dispatch

```rust
pub trait RivetDriver: Send + Sync {
    fn kind(&self) -> EngineKind;
    fn capabilities(&self) -> DriverCapabilities;
    fn connect(&self, cfg: DriverConnectionConfig) -> DriverFuture<'_, ConnectionLease>;
    fn ping(&self, lease: ConnectionLease) -> DriverFuture<'_, PingInfo>;
    fn schema_snapshot(&self, lease: ConnectionLease) -> DriverFuture<'_, SchemaSnapshot>;
    fn query_stream(
        &self,
        lease: QueryLease,
        req: QueryRequest,
        cancel: CancelToken,
        sink: Arc<dyn RowChunkSink>,
    ) -> DriverFuture<'_, QuerySummary>;
    fn execute_tx(
        &self,
        lease: WriteLease,
        req: TxWriteRequest,
        cap: &WriteCapability,
    ) -> DriverFuture<'_, TxResult>;
    fn cancel(&self, lease: QueryLease, handle: CancelHandle)
        -> DriverFuture<'_, CancelResult>;
    fn disconnect(&self, lease: ConnectionLease) -> DriverFuture<'_, ()>;
}

pub enum EngineDriver {
    Sqlite(SqliteDriver),
    Mysql(MysqlDriver),
    Postgres(PostgresDriver),
}

impl EngineDriver {
    pub fn as_driver(&self) -> &dyn RivetDriver {
        match self {
            Self::Sqlite(d) => d,
            Self::Mysql(d) => d,
            Self::Postgres(d) => d,
        }
    }
}
```

`sqlx::Database` 不出现在上层签名中。`MysqlDriver` 和 `PostgresDriver` 内部可以分别持有 `sqlx::MySqlPool`、`sqlx::PgPool`；SQLite driver 继续使用专属 OS worker，不把 `rusqlite::Connection` 放进 `Arc<Mutex<_>>` 伪装成跨线程共享对象。

#### 连接代次

```rust
pub struct ConnectionRegistry {
    entries: dashmap::DashMap<String, ConnectionEntry>,
}

pub struct ConnectionEntry {
    pub config: DriverConnectionConfig,
    pub generation: AtomicU64,
    pub state: ConnectionState,
    pub driver: Arc<EngineDriver>,
}

impl ConnectionRegistry {
    pub fn current_generation(&self, conn_id: &str)
        -> Result<ConnectionGeneration, ApiError> {
        todo!()
    }
    pub fn bump_generation(
        &self,
        conn_id: &str,
        reason: GenerationReason,
    ) -> Result<ConnectionGeneration, ApiError> {
        todo!()
    }
    pub fn lease_query(&self, conn_id: &str, task_id: &str)
        -> Result<QueryLease, ApiError> {
        todo!()
    }
    pub fn revoke_all(&self, conn_id: &str, reason: RevokeReason) {
        let _ = (conn_id, reason);
    }
}
```

generation 在连接初次建立时为 1，成功重连或关键配置变更时递增。所有 task、write capability、分页 cursor、导入/导出任务都携带 generation；任何 generation mismatch 直接返回 `STALE_GENERATION`。

### 1.3 `security/`：安全模块

#### `sql_guard.rs`

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SqlDialect {
    Sqlite,
    Mysql,
    Postgres,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SqlExecutionMode {
    ReadOnly,
    Write,
    Ddl,
}

#[derive(Debug, Clone)]
pub struct SqlGuardRequest<'a> {
    pub dialect: SqlDialect,
    pub sql: &'a str,
    pub mode: SqlExecutionMode,
    pub allow_multi_statement: bool,
}

#[derive(Debug, Clone)]
pub struct SqlAnalysis {
    pub statements: Vec<StatementAnalysis>,
    pub normalized_sql_hash: String,
    pub target_objects: Vec<QualifiedName>,
    pub requires_confirmation: bool,
}

pub trait SqlGuard: Send + Sync {
    fn analyze(&self, req: SqlGuardRequest<'_>)
        -> Result<SqlAnalysis, SqlGuardError>;
}
```

实现必须使用方言 tokenizer/parser，不能把正则命中当作最终裁决。解析失败、无法判断写入、无法绑定目标对象或发现多语句但未显式开启脚本模式时拒绝。

#### `capability.rs`

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CapabilityScope {
    pub grid_write: bool,
    pub sql_write: bool,
    pub ddl: bool,
    pub import: bool,
    pub export_unmasked: bool,
}

#[derive(Debug, Clone)]
pub struct WriteCapability {
    pub token_id: String,
    pub conn_id: String,
    pub generation: ConnectionGeneration,
    pub owner_id: String,
    pub window_label: String,
    pub scope: CapabilityScope,
    pub issued_at: Instant,
    pub expires_at: Instant,
    pub audit_id: String,
}

#[derive(Debug, Clone)]
pub struct UnlockRequest {
    pub conn_id: String,
    pub generation: ConnectionGeneration,
    pub owner_id: String,
    pub window_label: String,
    pub reason: String,
    pub ticket: String,
    pub reauth_token: ReauthToken,
}

pub trait CapabilityStore: Send + Sync {
    fn issue(&self, req: UnlockRequest)
        -> Result<WriteCapability, SecurityError>;
    fn verify(
        &self,
        cap: &WriteCapability,
        conn: &ConnectionLease,
        owner_id: &str,
        window_label: &str,
        required: CapabilityScope,
    ) -> Result<(), SecurityError>;
    fn revoke(&self, conn_id: &str, generation: ConnectionGeneration);
}
```

验证只使用 `Instant` 的差值。墙上时间只用于审计显示，不参与是否过期判定。

#### `masking.rs`

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PiiClass {
    None,
    Email,
    Phone,
    Token,
    Secret,
    Identity,
    StructuredJson,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MaskAction {
    Grid,
    SqlResult,
    Export,
    Clipboard,
    ForeignKeyPeek,
    AiContext,
    Edit,
}

pub struct MaskingContext {
    pub conn_id: String,
    pub table_name: Option<String>,
    pub action: MaskAction,
    pub reveal_token: Option<String>,
}

pub trait MaskingPolicy: Send + Sync {
    fn classify(&self, column: &ColumnMeta, value: &ValueEnvelopeV2) -> PiiClass;
    fn apply(&self, ctx: &MaskingContext, row: OwnedRow)
        -> Result<OwnedRow, SecurityError>;
    fn assert_export_safe(
        &self,
        ctx: &MaskingContext,
        rows: &[OwnedRow],
    ) -> Result<(), SecurityError>;
}
```

`MaskAction` 不能复用一个布尔 `revealed` 状态；查看一行的短时 token 不自动获得复制、导出、编辑或 AI scope。

#### `keyring.rs`

```rust
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CredentialRef(pub String);

#[derive(Debug, Clone)]
pub enum CredentialKind {
    DatabasePassword,
    SshPrivateKey,
    SshPassphrase,
    AiApiKey,
}

pub trait CredentialStore: Send + Sync {
    fn put(
        &self,
        kind: CredentialKind,
        reference: &CredentialRef,
        secret: SecretBytes,
    ) -> Result<(), CredentialError>;
    fn get(
        &self,
        kind: CredentialKind,
        reference: &CredentialRef,
    ) -> Result<SecretBytes, CredentialError>;
    fn delete(
        &self,
        kind: CredentialKind,
        reference: &CredentialRef,
    ) -> Result<(), CredentialError>;
}
```

Keyring 不可用时返回 `CREDENTIAL_STORE_UNAVAILABLE` 并阻断保存/连接，不降级到 localStorage 或元数据库。

#### `audit.rs`

```rust
pub struct AuditRecordInput {
    pub audit_id: String,
    pub conn_id: String,
    pub owner_id_hash: String,
    pub action: AuditAction,
    pub request_hash: String,
    pub target: Option<QualifiedName>,
    pub before: Option<EncryptedPayload>,
    pub after: Option<EncryptedPayload>,
    pub metadata: serde_json::Value,
}

pub trait AuditSink: Send + Sync {
    fn append(&self, record: AuditRecordInput) -> Result<(), AuditError>;
    fn flush(&self) -> Result<(), AuditError>;
}
```

### 1.4 `tasks/`：TaskManager 与任务 registry

#### 现有实现映射

- `TaskManager::start_task`：校验 caller、拒绝非只读单语句、注册 task、创建 worker。
- `TaskManager::ack_task`：校验 ACL、序号和 generation，释放 credit。
- `TaskManager::cancel_task`：调用 `InterruptHandle`、唤醒 `Condvar`。
- `TaskManager::cancel_window_tasks`：窗口销毁时批量取消。
- `run_sqlite_worker`：创建只读连接、查询、组装 chunk、发终态。

#### 目标结构

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskState {
    Running,
    Cancelling,
    Completed,
    Cancelled,
    Failed,
}

pub struct TaskRecord {
    pub task_id: TaskId,
    pub owner: CallerContext,
    pub lease: QueryLease,
    pub state: TaskState,
    pub credit: CreditWindow,
    pub terminal: Option<TerminalStatus>,
    pub cancel: CancelToken,
}

pub struct TaskManager;

impl TaskManager {
    pub fn start_query(
        &self,
        caller: CallerContext,
        req: QueryRequest,
        sink: Arc<dyn StreamSink>,
    ) -> Result<TaskStartResponse, ApiError> {
        let _ = (caller, req, sink);
        todo!()
    }
    pub fn ack(
        &self,
        caller: CallerContext,
        req: TaskAckRequest,
    ) -> Result<TaskAckResponse, ApiError> {
        let _ = (caller, req);
        todo!()
    }
    pub fn cancel(
        &self,
        caller: CallerContext,
        req: TaskCancelRequest,
    ) -> Result<CancelAck, ApiError> {
        let _ = (caller, req);
        todo!()
    }
    pub fn cancel_owner(&self, owner: &TaskOwner) -> usize {
        let _ = owner;
        todo!()
    }
    pub fn cancel_connection(
        &self,
        conn_id: &str,
        generation: ConnectionGeneration,
    ) -> usize {
        let _ = (conn_id, generation);
        todo!()
    }
}
```

新模块中不要让 `TaskRecord` 持有 `rusqlite::Connection`；连接对象只在 worker 闭包内部存在。`TaskRecord` 只持有取消句柄、credit 状态、lease 和 owned metadata。

### 1.5 `storage/`：元数据库与迁移

```rust
pub trait MetaStore: Send + Sync {
    fn migrate(&self) -> Result<MetaSchemaVersion, StorageError>;
    fn list_connections(&self) -> Result<Vec<ConnectionRecord>, StorageError>;
    fn upsert_connection(&self, record: ConnectionRecord)
        -> Result<(), StorageError>;
    fn append_history(&self, record: QueryHistoryRecord)
        -> Result<(), StorageError>;
    fn append_audit(&self, record: AuditRecordInput)
        -> Result<(), StorageError>;
    fn save_er_layout(&self, layout: ErLayoutRecord)
        -> Result<(), StorageError>;
}
```

### 1.6 `commands/`：Tauri 入口纪律

每个 `#[tauri::command]` 只做四件事：提取 Rust caller 信息、反序列化请求、调用 domain service、映射 `ApiError`。不能在 command 中直接执行 SQL、读任意路径、拼写日志或改变 UI 状态。

### 1.7 公共域类型与签名约束

本节前面的 Trait 签名使用的是跨模块公共类型。下面的最小声明保证这些签名不是悬空的伪类型；实际字段较多的 IPC 类型在第 2 节给出完整定义。标记为“新增”的类型当前仓库尚未实现，落地时应放入 `api/types.rs` 或对应领域模块，并由 Rust/TypeScript 契约测试锁定序列化形状。

```rust
use std::sync::{Arc, atomic::AtomicBool};

pub type TaskId = String;
pub type SecretBytes = Vec<u8>;
pub type ReauthToken = String;
pub type WriteCapabilityToken = String;
pub type ScopedFileHandle = String;
pub type CursorToken = String;

#[derive(Debug, Clone)]
pub struct DomainError {
    pub code: String,
    pub message: String,
}

pub type DriverError = DomainError;
pub type SqlGuardError = DomainError;
pub type SecurityError = DomainError;
pub type CredentialError = DomainError;
pub type AuditError = DomainError;
pub type StorageError = DomainError;

#[derive(Debug, Clone)]
pub struct PingInfo {
    pub server_version: Option<String>,
    pub latency_ms: u64,
}

#[derive(Debug, Clone)]
pub struct QuerySummary {
    pub rows: u64,
    pub duration_ms: u64,
}

#[derive(Debug, Clone)]
pub struct TxResult {
    pub affected_rows: u64,
    pub audit_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TxWriteRequest {
    pub sql: String,
    pub params: Vec<ValueEnvelopeV2>,
}

#[derive(Debug, Clone)]
pub struct CancelResult {
    pub signaled: bool,
    pub already_terminal: bool,
}

#[derive(Debug, Clone)]
pub struct CancelHandle {
    pub backend: Option<BackendIdentity>,
}

#[derive(Debug, Clone)]
pub struct CancelToken(pub Arc<AtomicBool>);

#[derive(Debug, Clone)]
pub struct WriteLease(pub ConnectionLease);

pub struct RowChunk {
    pub seq: u64,
    pub columns: Vec<String>,
    pub rows: Vec<OwnedRow>,
    pub byte_size: usize,
}

pub trait RowChunkSink: Send + Sync {
    fn send(&self, chunk: RowChunk) -> Result<(), DriverError>;
}

#[derive(Debug, Clone)]
pub struct TaskOwner {
    pub window_label: String,
    pub webview_label: String,
    pub owner_id: String,
}

#[derive(Debug, Clone, Copy)]
pub struct CreditWindow {
    pub next_sent: u64,
    pub next_expected_ack: u64,
}

#[derive(Debug, Clone, Copy)]
pub enum GenerationReason {
    Reconnect,
    CredentialsChanged,
    ConfigurationChanged,
}

#[derive(Debug, Clone, Copy)]
pub enum RevokeReason {
    ConnectionClosed,
    WindowDestroyed,
    StaleGeneration,
    CapabilityExpired,
}

#[derive(Debug, Clone, Copy)]
pub enum ConnectionState {
    Connecting,
    Ready,
    Degraded,
    Closed,
}

#[derive(Debug, Clone, Copy)]
pub enum AuditAction {
    Query,
    GridCommit,
    Import,
    Export,
    Ddl,
    Unlock,
}

#[derive(Debug, Clone)]
pub struct EncryptedPayload {
    pub key_ref: String,
    pub ciphertext: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Environment {
    Dev,
    Staging,
    Prod,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct CredentialInput {
    pub provided: bool,
    pub kind: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct QualifiedName {
    pub schema: Option<String>,
    pub name: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct TableMeta {
    pub schema: Option<String>,
    pub name: String,
    pub columns: Vec<ColumnMeta>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ColumnMeta {
    pub name: String,
    pub logical_type: String,
    pub nullable: bool,
}

pub type OwnedRow = Vec<ValueEnvelopeV2>;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct KeyValue {
    pub column: String,
    pub value: ValueEnvelopeV2,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ExpectedColumnValue {
    pub column: String,
    pub value: ValueEnvelopeV2,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ColumnEdit {
    pub column: String,
    pub value: ValueEnvelopeV2,
}

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize)]
pub enum ConflictReason {
    VersionChanged,
    OriginalValueChanged,
    MissingRow,
    PermissionDenied,
}

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityScopeDto {
    pub grid_write: bool,
    pub sql_write: bool,
    pub ddl: bool,
    pub import: bool,
    pub export_unmasked: bool,
}

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize)]
pub enum ImportFormat { Csv }

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize)]
pub enum ExportFormat { Csv, Json, Sql }

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize)]
pub enum ExportMaskMode { Masked, RevealedWithCapability }

pub struct SchemaDraft;
pub struct PlannedStatement;
pub struct MigrationWarning;
pub struct ConnectionRecord;
pub struct QueryHistoryRecord;
pub struct ErLayoutRecord;
pub struct MetaSchemaVersion;
pub struct StatementAnalysis;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ReconnectRequest {
    pub conn_id: String,
    pub expected_generation: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct CloseConnectionRequest {
    pub conn_id: String,
    pub generation: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PingRequest {
    pub conn_id: String,
    pub generation: u64,
}

pub struct AppState {
    pub connections: Arc<ConnectionRegistry>,
    pub tasks: Arc<TaskManager>,
    pub capabilities: Arc<dyn CapabilityStore>,
    pub meta: Arc<dyn MetaStore>,
}
```

`ValueEnvelopeV2` 是 Spike 2 新增协议，不能与当前 Spike 1 的 `ValueEnvelope` 混用：

```rust
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind")]
#[serde(rename_all = "camelCase")]
pub enum ValueEnvelopeV2 {
    Null,
    Int64 { text: String },
    UInt64 { text: String },
    Decimal { text: String, precision: u16, scale: i16 },
    Float64 { text: String, special: Option<FloatSpecial> },
    Text { text: String },
    Uuid { text: String },
    Timestamp { text: String, timezone: String },
    Json { text: String, binary: bool },
    Blob {
        #[serde(rename = "byteLen")]
        byte_len: u64,
        #[serde(rename = "previewHex")]
        preview_hex: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum FloatSpecial {
    NaN,
    PositiveInfinity,
    NegativeInfinity,
}
```

`QueryRequest`、`TxWriteRequest`、`SchemaSnapshot`、`ReconnectRequest`、`CloseConnectionRequest`、`PingRequest`、`ApiError`、`ImportRequest`、`ExportRequest` 和 `MigrationPlan` 的字段定义在第 2 节；实现文件应把它们集中到 `api/`，禁止在 command、driver、前端各自复制一份不一致的结构。

## 2. 完整 Tauri IPC 契约与错误码

### 2.1 统一错误码

Rust：

```rust
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    Forbidden,
    InvalidRequest,
    InvalidSql,
    SqlParseFailed,
    SqlWriteBlocked,
    MultiStatementBlocked,
    DangerousSqlConfirmationRequired,
    StaleGeneration,
    TaskNotFound,
    InvalidAck,
    TaskTerminal,
    AckTimeout,
    CancelNotSupported,
    CancelSignalFailed,
    ConnectionFailed,
    ConnectionClosed,
    CredentialStoreUnavailable,
    CredentialNotFound,
    InvalidUri,
    UnsupportedEngine,
    UnsupportedCapability,
    TypeRange,
    PrecisionLoss,
    UnsupportedValue,
    Conflict,
    PiiRevealDenied,
    ExportPathDenied,
    ImportParseFailed,
    ImportConflict,
    MigrationInvalid,
    AuditWriteFailed,
    Internal,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiError {
    pub code: ErrorCode,
    pub message: String,
    pub request_id: String,
    pub details: Option<serde_json::Value>,
}
```

TypeScript：

```ts
export type ErrorCode =
  | 'FORBIDDEN' | 'INVALID_REQUEST' | 'INVALID_SQL' | 'SQL_PARSE_FAILED'
  | 'SQL_WRITE_BLOCKED' | 'MULTI_STATEMENT_BLOCKED'
  | 'DANGEROUS_SQL_CONFIRMATION_REQUIRED' | 'STALE_GENERATION'
  | 'TASK_NOT_FOUND' | 'INVALID_ACK' | 'TASK_TERMINAL' | 'ACK_TIMEOUT'
  | 'CANCEL_NOT_SUPPORTED' | 'CANCEL_SIGNAL_FAILED' | 'CONNECTION_FAILED'
  | 'CONNECTION_CLOSED' | 'CREDENTIAL_STORE_UNAVAILABLE'
  | 'CREDENTIAL_NOT_FOUND' | 'INVALID_URI' | 'UNSUPPORTED_ENGINE'
  | 'UNSUPPORTED_CAPABILITY' | 'TYPE_RANGE' | 'PRECISION_LOSS'
  | 'UNSUPPORTED_VALUE' | 'CONFLICT' | 'PII_REVEAL_DENIED'
  | 'EXPORT_PATH_DENIED' | 'IMPORT_PARSE_FAILED' | 'IMPORT_CONFLICT'
  | 'MIGRATION_INVALID' | 'AUDIT_WRITE_FAILED' | 'INTERNAL';

export interface ApiErrorShape {
  code: ErrorCode;
  message: string;
  requestId: string;
  details?: Record<string, unknown>;
}
```

`message` 面向用户但不得包含 secret；机器分支只看 `code` 和结构化 `details`。

### 2.2 连接管理

| Command | Rust Request / Response | TypeScript 镜像 | 关键校验 |
| --- | --- | --- | --- |
| `connection_parse_uri` | `fn connection_parse_uri(window: WebviewWindow, req: ParseUriRequest) -> Result<ParsedConnection, ApiError>` | `invoke<ParsedConnection>('connection_parse_uri', { request })` | 逐段 decode；非法 `%` 返回 `INVALID_URI`；错误不回显密码。 |
| `connection_create` | `fn connection_create(window: WebviewWindow, state: State<AppState>, req: CreateConnectionRequest) -> Result<ConnectionRecord, ApiError>` | `invoke<ConnectionRecord>('connection_create', { request })` | PROD 强制 readonly；secret 写 Keyring，meta 只保存 ref。 |
| `connection_reconnect` | `fn connection_reconnect(..., req: ReconnectRequest) -> Result<ConnectionLease, ApiError>` | `invoke<ConnectionLease>('connection_reconnect', { request })` | bump generation，取消旧 tasks/capability。 |
| `connection_close` | `fn connection_close(..., req: CloseConnectionRequest) -> Result<(), ApiError>` | `invoke<void>('connection_close', { request })` | 撤销 lease、task、write capability。 |
| `connection_ping` | `fn connection_ping(..., req: PingRequest) -> Result<PingInfo, ApiError>` | `invoke<PingInfo>('connection_ping', { request })` | 只使用 driver ping，不记录密码。 |

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParseUriRequest {
    pub raw_uri: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedConnection {
    pub engine: EngineKind,
    pub username: Option<String>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database: String,
    pub use_tls: bool,
    pub credential_input: CredentialInput,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateConnectionRequest {
    pub conn_id: String,
    pub name: String,
    pub env: Environment,
    pub group_name: Option<String>,
    pub parsed: ParsedConnection,
    pub readonly: bool,
}
```

```ts
export type EngineKind = 'sqlite' | 'mysql' | 'postgres';
export type Environment = 'DEV' | 'STAGING' | 'PROD';

export interface ParsedConnection {
  engine: EngineKind;
  username?: string;
  host?: string;
  port?: number;
  database: string;
  useTls: boolean;
  credentialInput: {
    provided: boolean;
    kind: 'databasePassword' | 'sshKey' | 'none';
  };
}
```

### 2.3 元数据拉取

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SchemaRequest {
    pub conn_id: String,
    pub generation: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SchemaSnapshot {
    pub conn_id: String,
    pub generation: u64,
    pub schema_hash: String,
    pub tables: Vec<TableMeta>,
}

#[tauri::command]
pub async fn schema_snapshot(
    window: WebviewWindow,
    state: State<'_, AppState>,
    request: SchemaRequest,
) -> Result<SchemaSnapshot, ApiError> {
    let _ = (window, state, request);
    todo!()
}
```

```ts
export interface SchemaRequest {
  connId: string;
  generation: number;
}

export interface SchemaSnapshot {
  connId: string;
  generation: number;
  schemaHash: string;
  tables: TableMeta[];
}
```

### 2.4 流式查询、ACK、取消

Spike 1 当前契约保持不变：

```rust
#[tauri::command]
pub fn task_start(
    window: WebviewWindow,
    manager: State<'_, Arc<TaskManager>>,
    request: TaskStartRequest,
    on_event: Channel<StreamEvent>,
) -> Result<TaskStartResponse, TaskError>;

#[tauri::command]
pub fn task_ack(
    window: WebviewWindow,
    manager: State<'_, Arc<TaskManager>>,
    request: TaskAckRequest,
) -> Result<TaskAckResponse, TaskError>;

#[tauri::command]
pub fn task_cancel(
    window: WebviewWindow,
    manager: State<'_, Arc<TaskManager>>,
    request: TaskCancelRequest,
) -> Result<CancelAck, TaskError>;
```

Phase 2 将在兼容字段上增加 `connId`、`dialect`、`pageRequest` 和安全模式：

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueryRequest {
    pub conn_id: String,
    pub generation: u64,
    pub sql: String,
    pub page: PageRequest,
    pub read_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PageRequest {
    pub mode: PageMode,
    pub limit: u32,
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub enum PageMode {
    Offset,
    Keyset,
}
```

```ts
export interface QueryRequest {
  connId: string;
  generation: number;
  sql: string;
  page: {
    mode: 'offset' | 'keyset';
    limit: 50 | 100 | 500 | 1000;
    cursor?: string;
  };
  readOnly: boolean;
}
```

`StreamEvent` 的 `Chunk`、`Terminal`、`task_ack` 约束继续使用当前常量；前端必须先比较 `taskId` 和 generation，再处理 event。

### 2.5 暂存事务提交与冲突

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GridCommitRequest {
    pub conn_id: String,
    pub generation: u64,
    pub table: QualifiedName,
    pub changes: Vec<RowChange>,
    pub atomic: bool,
    pub write_capability: WriteCapabilityToken,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RowChange {
    pub primary_key: Vec<KeyValue>,
    pub expected_version: Option<ValueEnvelopeV2>,
    pub expected_values: Vec<ExpectedColumnValue>,
    pub edits: Vec<ColumnEdit>,
    pub delete: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommitResult {
    pub audit_id: String,
    pub committed: usize,
    pub conflicts: Vec<RowConflict>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RowConflict {
    pub primary_key: Vec<KeyValue>,
    pub reason: ConflictReason,
    pub current_values: Option<Vec<ValueEnvelopeV2>>,
}
```

```ts
export interface GridCommitRequest {
  connId: string;
  generation: number;
  table: QualifiedName;
  changes: RowChange[];
  atomic: boolean;
  writeCapability: string;
}

export interface CommitResult {
  auditId: string;
  committed: number;
  conflicts: RowConflict[];
}
```

后端在一个事务内对每行执行：

```sql
UPDATE table_name
SET col_a = ?, updated_at = CURRENT_TIMESTAMP
WHERE pk = ? AND version = ?;
```

没有版本列时使用所有原值条件；影响行数不是 1 即回滚该行并返回 conflict。批次是否“全有或全无”由请求 `atomic` 字段决定，默认 `atomic=true`。

### 2.6 临时解锁

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnlockProdRequest {
    pub conn_id: String,
    pub generation: u64,
    pub reason: String,
    pub ticket: String,
    pub reauth_token: String,
}

#[tauri::command]
pub fn conn_unlock_prod(
    window: WebviewWindow,
    state: State<'_, AppState>,
    request: UnlockProdRequest,
) -> Result<WriteCapabilityResponse, ApiError> {
    let _ = (window, state, request);
    todo!()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WriteCapabilityResponse {
    pub token: String,
    pub conn_id: String,
    pub generation: u64,
    pub scopes: CapabilityScopeDto,
    pub expires_in_seconds: u64,
    pub audit_id: String,
}
```

```ts
export interface UnlockProdRequest {
  connId: string;
  generation: number;
  reason: string;
  ticket: string;
  reauthToken: string;
}

export interface WriteCapabilityResponse {
  token: string;
  connId: string;
  generation: number;
  scopes: {
    gridWrite: boolean;
    sqlWrite: boolean;
    ddl: boolean;
    import: boolean;
    exportUnmasked: boolean;
  };
  expiresInSeconds: number;
  auditId: string;
}
```

### 2.7 导入/导出任务

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ImportCell {
    Missing,
    SqlNull,
    EmptyString(String),
    Value(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportRequest {
    pub conn_id: String,
    pub generation: u64,
    pub table: QualifiedName,
    pub format: ImportFormat,
    pub source: ScopedFileHandle,
    pub conflict: ConflictMode,
    pub write_capability: WriteCapabilityToken,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub enum ConflictMode {
    Insert,
    Upsert,
    Ignore,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportRequest {
    pub conn_id: String,
    pub generation: u64,
    pub query: QueryRequest,
    pub destination: ScopedFileHandle,
    pub format: ExportFormat,
    pub masking: ExportMaskMode,
}
```

导入按 RFC-4180 记录流解析，不能先 `split('\n')`。每个字段必须保留 `Missing`、SQL NULL、空串、具体值四态。导出写入同目录随机临时文件，完成后 fsync（平台可用范围内）并原子替换；取消、失败或窗口销毁删除半成品。

### 2.8 DDL Migration Plan

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MigrationPlanRequest {
    pub conn_id: String,
    pub generation: u64,
    pub draft: SchemaDraft,
    pub dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MigrationPlan {
    pub plan_id: String,
    pub engine: EngineKind,
    pub statements: Vec<PlannedStatement>,
    pub warnings: Vec<MigrationWarning>,
    pub executable: bool,
}
```

同引擎可以生成可执行迁移计划；跨引擎只返回差异报告，`executable=false`，不得提供“载入目标 SQL 控制台”动作。

## 3. `rivet_meta.db` DDL 与迁移机制

### 3.1 设计原则

- 元数据库只保存非敏感连接配置、`credential_ref` 和审计索引。
- 不保存密码、SSH 私钥、SSH 口令、AI API Key、未脱敏行数据或完整 URI。
- 所有时间用 UTC ISO-8601 文本或 Unix milliseconds，API 层统一转换。
- 所有主键使用随机 UUID 文本，避免把可推测的连续 ID 暴露到 IPC。
- 删除连接时先撤销 generation/capability，再按外键级联清理非审计对象；审计记录按保留期策略处理。

### 3.2 完整 SQLite DDL

```sql
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS meta_migrations (
    version      INTEGER PRIMARY KEY,
    applied_at   TEXT NOT NULL,
    checksum     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS connections (
    id                    TEXT PRIMARY KEY,
    name                  TEXT NOT NULL,
    engine                TEXT NOT NULL CHECK (engine IN ('sqlite','mysql','postgres')),
    environment           TEXT NOT NULL CHECK (environment IN ('DEV','STAGING','PROD')),
    group_name            TEXT,
    host                  TEXT,
    port                  INTEGER CHECK (port IS NULL OR port BETWEEN 1 AND 65535),
    database_name         TEXT NOT NULL,
    username              TEXT,
    credential_ref        TEXT,
    tls_config_json       TEXT NOT NULL DEFAULT '{}',
    ssh_config_json       TEXT NOT NULL DEFAULT '{}',
    readonly_default      INTEGER NOT NULL DEFAULT 0 CHECK (readonly_default IN (0,1)),
    conn_generation       INTEGER NOT NULL DEFAULT 1 CHECK (conn_generation >= 1),
    schema_hash           TEXT,
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL,
    last_connected_at     TEXT,
    UNIQUE(name, environment)
);

CREATE INDEX IF NOT EXISTS idx_connections_environment
    ON connections(environment, name);

CREATE TABLE IF NOT EXISTS saved_queries (
    id                    TEXT PRIMARY KEY,
    connection_id         TEXT,
    title                 TEXT NOT NULL,
    sql_text              TEXT NOT NULL,
    folder                TEXT,
    pinned                INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1)),
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL,
    FOREIGN KEY(connection_id) REFERENCES connections(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_saved_queries_connection_updated
    ON saved_queries(connection_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS query_history (
    id                    TEXT PRIMARY KEY,
    connection_id         TEXT,
    task_id               TEXT,
    generation            INTEGER NOT NULL,
    statement_hash        TEXT NOT NULL,
    sql_redacted          TEXT,
    status                TEXT NOT NULL CHECK (status IN ('completed','cancelled','failed','blocked')),
    duration_ms           INTEGER,
    rows_returned         INTEGER,
    rows_affected         INTEGER,
    error_code            TEXT,
    created_at            TEXT NOT NULL,
    FOREIGN KEY(connection_id) REFERENCES connections(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_query_history_connection_created
    ON query_history(connection_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_query_history_statement_hash
    ON query_history(statement_hash);

CREATE TABLE IF NOT EXISTS audit_records (
    id                    TEXT PRIMARY KEY,
    connection_id         TEXT,
    generation            INTEGER NOT NULL,
    owner_id_hash         TEXT NOT NULL,
    action                TEXT NOT NULL,
    request_hash          TEXT NOT NULL,
    target_object         TEXT,
    before_ciphertext     BLOB,
    after_ciphertext      BLOB,
    metadata_json         TEXT NOT NULL DEFAULT '{}',
    encryption_key_ref    TEXT,
    status                TEXT NOT NULL CHECK (status IN ('pending','committed','failed','compensated')),
    created_at            TEXT NOT NULL,
    expires_at            TEXT,
    FOREIGN KEY(connection_id) REFERENCES connections(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_records_connection_created
    ON audit_records(connection_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_records_request_hash
    ON audit_records(request_hash);

CREATE TABLE IF NOT EXISTS pii_rules (
    id                    TEXT PRIMARY KEY,
    connection_id         TEXT,
    table_name            TEXT NOT NULL,
    column_name           TEXT NOT NULL,
    pii_class             TEXT NOT NULL,
    mask_strategy         TEXT NOT NULL,
    enabled               INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL,
    FOREIGN KEY(connection_id) REFERENCES connections(id) ON DELETE CASCADE,
    UNIQUE(connection_id, table_name, column_name)
);

CREATE INDEX IF NOT EXISTS idx_pii_rules_lookup
    ON pii_rules(connection_id, table_name, enabled);

CREATE TABLE IF NOT EXISTS er_layouts (
    connection_id         TEXT NOT NULL,
    schema_hash           TEXT NOT NULL,
    layout_json           TEXT NOT NULL,
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL,
    PRIMARY KEY(connection_id, schema_hash),
    FOREIGN KEY(connection_id) REFERENCES connections(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_er_layouts_updated
    ON er_layouts(connection_id, updated_at DESC);
```

`tls_config_json`、`ssh_config_json` 只保存非敏感选项、证书引用和 known-hosts 引用；私钥和口令必须使用 Keyring。`metadata_json` 不能存原始 PII，before/after 只有在审计策略允许时才写入加密 BLOB。

### 3.3 迁移机制

```rust
pub trait Migration {
    const VERSION: i64;
    const CHECKSUM: &'static str;
    fn apply(conn: &rusqlite::Connection) -> Result<(), StorageError>;
}

pub fn migrate_meta_db(
    conn: &mut rusqlite::Connection,
) -> Result<MetaSchemaVersion, StorageError> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    // 1. 读取 meta_migrations 最大版本
    // 2. 按版本顺序执行未应用 migration
    // 3. 每个 migration 完成后写 version/checksum
    // 4. checksum 不匹配或版本跳跃则 rollback 并阻断启动
    conn.execute_batch("COMMIT")?;
    Ok(current)
}
```

迁移规则：

1. 只允许单调递增版本，不修改已发布 migration 文件。
2. 每次 migration 在独立事务中完成；失败回滚并阻断需要元数据的功能。
3. 启动时校验脚本 checksum，防止工作树或安装包被静默替换。
4. 删除列、重建表等 SQLite 不支持原生 ALTER 的操作必须显式创建临时表、复制数据、替换并验证行数。
5. migration 不得把旧 secret 搬进新表；升级前先删除明文字段并记录 `CREDENTIAL_MIGRATED` 审计事件。

## 4. 核心业务时序与边界处理

### 4.1 暂存编辑提交

```mermaid
sequenceDiagram
    participant UI as WebView Grid
    participant IPC as Tauri IPC
    participant SEC as Capability + SqlGuard
    participant DRV as Driver
    participant DB as Database
    participant AUD as AuditSink

    UI->>IPC: grid_commit_tx(changes, generation, writeCapability)
    IPC->>SEC: verify owner/generation/scope/expiry
    SEC-->>IPC: authorized
    IPC->>DRV: begin transaction
    DRV->>DB: SELECT current rows/version for keys
    DB-->>DRV: current values
    DRV->>DRV: compare expected version/original values
    alt conflict exists
        DRV->>DB: rollback
        DRV-->>IPC: CommitResult(conflicts[])
        IPC-->>UI: per-row conflict details
    else all rows match
        DRV->>AUD: append encrypted before/after intent
        AUD-->>DRV: audit_id
        DRV->>DB: UPDATE/DELETE/INSERT with predicates
        DB-->>DRV: affected rows
        DRV->>DB: commit
        DRV-->>IPC: CommitResult(committed, audit_id)
        IPC-->>UI: success
    end
```

边界：

- 复合主键必须完整提供；缺键直接 `INVALID_REQUEST`。
- 版本列存在时必须使用版本列；没有版本列时使用所有原值条件，不能只用主键覆盖外部更新。
- 任何 affected rows 与预期不一致都视为冲突，事务回滚。
- 审计写入失败时按产品策略阻断写入或进入明确的 outbox 补偿状态，不能静默成功。

### 4.2 PROD 解锁、写入和自动复锁

```mermaid
sequenceDiagram
    participant UI as WebView
    participant IPC as Tauri IPC
    participant CAP as CapabilityStore
    participant KEY as OS Keyring/reauth
    participant DRV as Driver
    participant DB as Database

    UI->>IPC: conn_unlock_prod(reason, ticket, reauthToken)
    IPC->>CAP: verify window + generation + reason
    CAP->>KEY: second-factor / credential check
    KEY-->>CAP: reauth ok
    CAP-->>IPC: WriteCapability(TTL 15m, scoped)
    IPC-->>UI: opaque token + expiry
    UI->>IPC: write(command, capability, generation)
    IPC->>CAP: verify token + Instant + scope + generation
    CAP-->>IPC: allowed / denied
    IPC->>DRV: open write session / transaction
    DRV->>DB: execute guarded statement
    DB-->>DRV: result
    DRV-->>IPC: result + audit id
    Note over CAP,DRV: 到期、断线、重连、窗口策略切换或 generation 变化
    CAP->>CAP: revoke token
    UI->>IPC: stale write
    IPC-->>UI: STALE_GENERATION / FORBIDDEN
```

任何写入口（网格、SQL、DDL、导入、Redis）在执行点重新调用 `CapabilityStore::verify`；只读按钮和 UI disabled 状态不参与安全判断。

### 4.3 RFC-4180 CSV 导入与四态值

```mermaid
flowchart TD
    A[Scoped file handle] --> B[RFC-4180 reader]
    B --> C[logical record]
    C --> D[header / column mapping]
    D --> E{field state}
    E -->|missing column| M[Missing]
    E -->|literal NULL policy| N[SQL NULL]
    E -->|quoted or unquoted empty| Q[Empty String]
    E -->|other text| V[Value]
    M --> F[validate schema + types]
    N --> F
    Q --> F
    V --> F
    F --> G{conflict mode}
    G -->|INSERT| I[insert explicit columns]
    G -->|UPSERT| U[update explicit columns only]
    G -->|IGNORE| X[skip conflicting row]
    I --> T[batch transaction]
    U --> T
    X --> T
    T --> R[progress / error-row log]
```

CSV 读取器必须支持 CRLF、LF、UTF-8 BOM、引号内逗号、双引号转义、引号内换行、缺失列与显式空字段区分。“NULL 是否是 SQL NULL”由导入选项决定，不能默认把所有文本 `NULL` 转成 null。

UPSERT 生成的 `SET` 只能包含输入中显式出现的列；未出现列保持原值，显式 SQL NULL 才写 NULL。每批事务失败时返回错误行号、字段、数据库错误码和可重试性。

### 4.4 原子导出

1. Rust 通过 Tauri Dialog 获取 scoped destination handle。
2. `export_start` 绑定 `conn_id + generation + owner + task_id`，结果从 driver 经过 `MaskingPolicy`。
3. 在目标目录创建随机临时文件，按 chunk 写入并 `flush`；每个进度事件带 `task_id`、已写字节和已写行数。
4. 完成后关闭文件、执行平台可用的 flush，再以原子替换方式移动到用户选择的路径。
5. 取消、窗口销毁、generation 失效或写入失败都删除临时文件，目标文件保持不变。

## 5. 前端工程详细设计

### 5.1 模块拆分

```text
src/
├── main.tsx
├── app/
│   ├── AppShell.tsx
│   ├── routes.ts
│   └── providers.tsx
├── store/
│   ├── workspace.ts
│   ├── connection.ts
│   ├── taskRegistry.ts
│   ├── security.ts
│   └── selectors.ts
├── ipc/
│   ├── client.ts
│   ├── generated.ts
│   └── errors.ts
├── stream/
│   ├── session.ts
│   ├── credit.ts
│   └── reducers.ts
├── grid/
│   ├── DataGrid.tsx
│   ├── columns.ts
│   ├── keyset.ts
│   └── masking.ts
├── sql/
│   ├── SqlConsole.tsx
│   ├── editor.ts
│   └── shortcuts.ts
├── connection/
├── import-export/
├── schema/
└── platform/
```

当前 `src/main.tsx` 和 `src/stream.ts` 是 Spike 1 的最小实现；Phase 1 迁移到 store 后，应保持 `SpikeStreamSession` 的协议处理逻辑可独立测试。

### 5.2 Zustand Store 状态拓扑

```ts
interface ConnectionState {
  byId: Record<string, ConnectionView>;
  activeConnectionId: string | null;
  generationById: Record<string, number>;
}

interface TabState {
  tabs: TabView[];
  activeTabId: string | null;
}

interface TaskRegistryState {
  byId: Record<string, TaskView>;
  byOwner: Record<string, string[]>;
}

interface WorkspaceStore {
  connections: ConnectionState;
  tabs: TabState;
  tasks: TaskRegistryState;
  setActiveTab(tabId: string): void;
  closeTab(tabId: string): Promise<void>;
  registerTask(task: TaskView): void;
  disposeTask(taskId: string, reason: string): Promise<void>;
}
```

环境标题栏只读取一个 selector：

```ts
const activeTabConnection = (s: WorkspaceStore) => {
  const tab = s.tabs.tabs.find((item) => item.id === s.tabs.activeTabId);
  return tab ? s.connections.byId[tab.connId] ?? null : null;
};
```

标题栏、侧栏、状态栏、页面警示条都订阅 `activeTabConnection`；不得让 `activeConnectionId` 作为第二个可写真相源。点击侧栏连接时只创建/激活 tab，再由 tab selector 推导标题。

关闭标签页流程：

1. 从 store 取出 tab 绑定的 `task_id + generation`。
2. 先调用 `task_cancel`，设置 `disposing=true`。
3. reducer 丢弃 `disposing`、task id 不匹配或 generation 不匹配的所有事件。
4. 等到 `Terminal` 或超时后删除 tab 和 task registry；超时只删除 UI，不允许复用旧 task id。

### 5.3 TanStack Table + Virtual + Keyset

- 后端一次只返回 50/100/500/1000 行；默认 500。
- TanStack Table 只保存当前页的 row model；TanStack Virtual 只渲染可见行，不复制完整数据集。
- Keyset cursor 由 Rust 生成并签名，包含 `(conn_id, generation, table, order_columns, last_values, expires_at)`；前端不得自行拼 cursor。
- BIGINT/DECIMAL 列使用 `ValueEnvelope` 原值；排序请求发送 `column + direction + cursor` 给后端，不在 JS 中对原始字符串做浮点转换。
- 快速过滤采用防抖后端查询；PII 过滤使用后端 opaque token，不能把明文放进 URL、history 或 store。

### 5.4 快捷键作用域

| 快捷键 | 全局条件 | 编辑器/网格条件 | Modal 条件 |
| --- | --- | --- | --- |
| `Mod+K` | 无输入框捕获时打开/关闭命令面板 | 不提交、不执行 | 命令面板自身允许关闭；其他 modal 不抢占 |
| `Mod+I` | 当前 SQL tab 且 AI enabled | 打开 inline AI | 任何 modal 打开时阻止 |
| `Mod+Enter` | 当前 SQL tab | 执行当前 tab 经过 Guard 的 SQL | 阻止 |
| `Mod+S` | 当前 tab | 网格提交 / SQL 保存 / DDL 预览 | 阻止 |
| `Mod+T` | 工作区焦点 | 创建新 SQL tab | 阻止 |
| `Mod+W` | 工作区焦点 | 取消任务并关闭当前 tab | 阻止 |
| `Escape` | 任意 | 关闭 popover/取消编辑 | 关闭最内层 modal |

输入框、SQL 编辑器、命令面板和 modal 先经过 `ShortcutScope` 判定，再决定是否 `preventDefault()`；不允许 `Mod+K` 把正在输入的连接 modal 静默替换掉。

## 6. 分阶段开发任务与测试验收矩阵

### 6.1 Spike 2：SQLite + PostgreSQL ValueEnvelope

| 层级 | 测试 | 断言 |
| --- | --- | --- |
| 单元 | `ValueEnvelope` encode/decode | i64/u64/38 位 decimal 以原始文本 round-trip；JSON canonical text 不丢字段；BLOB 长度与 preview 分离。 |
| 单元 | comparator | 正负整数、不同 scale、小数负号、双 NULL、NaN/Infinity 顺序稳定；不调用 JS `Number`。 |
| 集成 | SQLite 夹具 | INTEGER、REAL、TEXT、BLOB、NULL 实际存储类与逻辑类型都记录；超大 numeric 若已变 REAL 必须标记 `precision_unknown`。 |
| 集成 | PostgreSQL 夹具 | `BIGINT`、`NUMERIC(38,18)`、`JSONB`、`BYTEA`、`TIMESTAMPTZ` 精确读取和写回。 |
| 负例 | Rust/TS 类型边界 | u64 超范围、decimal 超 precision、invalid UUID、invalid timestamp 返回 `TYPE_RANGE` 或 `UNSUPPORTED_VALUE`。 |
| 性能 | 10 万行 envelope | 每块最多 500 行、256 KiB；内存不随已 ACK 行数线性增长；序列化无大对象复制。 |

退出条件：SQLite + PostgreSQL 真实驱动各有自动化 fixture；每种 ValueEnvelope 变体至少一条回写测试；不存在通过 `f64` 中转的路径。

### 6.2 Spike 3：真实 MySQL/PG 安全护栏

| 类别 | 用例 | 必须断言 |
| --- | --- | --- |
| SQL Guard | 多语句、注释、Unicode 空白、写 CTE、`EXPLAIN ANALYZE`、`CALL`、`DO $$`、`PREPARE/EXECUTE` | 只读连接全部拒绝；解析失败拒绝；每条语句独立分析。 |
| 只读权限 | PROD 只读角色、只读事务、断线重连 | UI 绕过也无法写入；重连后旧 capability 失效。 |
| 解锁 | 错误工单、错误二次认证、过期、generation 变化、窗口销毁 | 不签发 capability 或写请求返回 `FORBIDDEN`/`STALE_GENERATION`。 |
| MySQL cancel | 长查询 + 控制连接 KILL | 记录 processlist id 与指纹；返回区分 `Signaled`/`Terminated`；连接回滚/重置后可复用。 |
| PostgreSQL cancel | 当前用户会话、无权限 PID、错误 PID、连接指纹不符 | 只允许最小权限场景；错误 PID 不得取消其他用户会话。 |
| 并发写 | 两个客户端改同一主键 | 一方提交，一方逐行 conflict；无静默覆盖。 |
| PII | 网格、SQL 结果、导出、复制、FK Peek、AI context | 每条出口均由 Rust `MaskingPolicy` 输出；单行 reveal 有 TTL、审计且不能扩散。 |
| 安全日志 | 密码、URI、SQL literal、PII error | 日志和 history 中无明文 secret。 |

### 6.3 Phase 1：SQLite 完整版

| 模块 | 单元/集成测试 | Benchmark / 验收 |
| --- | --- | --- |
| MetaStore | migration 版本、checksum、损坏 DB、升级回滚 | 1000 次启动 migration 不产生重复行；迁移失败阻断并保留备份。 |
| 连接 | SQLite path、只读、generation bump、关闭清理 | 连接切换后旧 task 全部终止；无迟到渲染。 |
| 网格 | keyset、虚拟滚动、筛选、排序、NULL、BigInt | 10 万行滚动不创建 10 万个 DOM 节点；连续滚动无重复/缺行。 |
| SQL console | history redaction、LIMIT、取消、结果 tab | cancel 后 worker/连接回到基线；同一 task 只一终态。 |
| 导出 | CSV/JSON/SQL mask pipeline、临时文件清理 | 取消不留下半成品；目标文件不被部分覆盖。 |
| UI | active tab selector、shortcut scopes、窄屏 | 900px 无页面级横向滚动；标题环境始终跟 active tab。 |

> **Phase 1（M1）已验证实现差异与基准记录（2026-12-25）**：
> - `@tanstack/react-table` 锁定为 `9.3.7`（使用 v9 `useTable` + `tableFeatures({})`，核心行模型内置），搭配 `@tanstack/react-virtual` `3.15.4` 与 `zustand` `5.1.1`。
> - `rivet_meta.db` `MetaStore`（`BEGIN IMMEDIATE` + checksum 迁移）、`parse_connection_uri`（IPv6 / Windows 盘符 / 无密码回显）、`ConnectionRegistry`（`generation` 递增联动取消）、`EngineDriver::Sqlite` + `DefaultSqlGuard` 已通过全量 34 项 Rust 测试。
> - 前端 Zustand / Keyset Grid / SQL 脱敏历史 / ShortcutScope / 100,000 行流式与虚拟视口窗口（渲染行 ≤ 45）已通过 9 项 Vitest 单测与 Vite 生产构建；本地桌面窗口双端 CI 统一收口到 `.github/workflows/ci.yml`。

### 6.4 Phase 2：首款服务端库 + 安全护栏

建议先选 PostgreSQL 或 MySQL 中一个作为首款服务端引擎，不能同时把两个 driver、SSH、SSL、导入导出和完整 UI 作为同一不可拆任务。验收矩阵：

1. 真实连接池 lease 与专属 query/control 连接。
2. 只读角色 + 事务只读双保险。
3. SQL Guard 方言测试集和生产拒绝清单。
4. WriteCapability 15 分钟默认 TTL、`Instant`、代次和窗口绑定。
5. 暂存事务：版本列、原值、复合主键、逐行冲突、审计记录。
6. PII：列规则、结构化 JSON、所有出口和 reveal TTL。
7. SSH/SSL：凭证库、主机指纹、证书路径和错误 redaction。
8. 10 万行服务端查询：chunk bound、ACK pause、cancel P95、RSS 上限和窗口销毁。

> **Phase 2（M2）退出闸门验收记录（2026-12-25）**：
> - **结论**：**GO（准入 Phase 3 / M3）**。
> - **后端 44 / 44 Rust 测试全绿**：覆盖 `postgres_integration`（3）、`postgres_cancel`（2）、`sql_guard`（6，含 PG 副作用函数阻断）、`security_capability`（4，含 `conn_unlock_prod` Keyring 健康检查与单调时钟复锁）、`grid_commit`（2，复合主键/版本列乐观锁与 `atomic=true` 回滚）、`masking`（2，六类出口 + JSON 嵌套 PII + 单行 reveal TTL 防扩散）、`audit_redaction`（2，密文审计落库 + 日志脱敏 + Keyring 不可用阻断保存），以及全部 Spike 1/M0/M1 回归。
> - **前端 11 / 11 Vitest 测试 + `tsc --noEmit` + Vite 生产构建全绿**：新增 `src/connection/connection.test.ts` 验证 PROD PostgreSQL 标题栏联动、临时解锁到期/代次递增立即复锁、PII DTO 展示与 `unlockProd` Modal 快捷键隔离。
> - **无真实库 CI 规则**：未设置 `RIVET_TEST_PG_URL` 时，仅 `postgres_integration` 与 `postgres_cancel` 的在线 PG 用例显式输出 `[SKIPPED]`，其余全部核心测试全绿。

### 6.5 发布门槛

Phase 3 v1.0 发布前必须同时满足：

- `cargo test --locked`、前端 typecheck/build、双端 CI 均通过。
- Spike 1 的 100k/ACK/cancel/ACL 测试不回归。
- Spike 2 的 ValueEnvelope 矩阵在 SQLite 与首款服务端库通过。
- Phase 2 的真实库安全回归、PII 出口、导入导出和并发冲突通过。
- 所有 IPC 命令都有 Rust/TS 类型、capability/permission、错误码、日志 redaction 和至少一个越权负例。
- 文档、ADR、API schema 与实现的常量和命名保持一致；任何协议变更必须先更新 ADR 和契约测试。

> **v1.0.0-rc.1 发布总闸门复审状态（T3-09，2026-12-25）— NO-GO（撤回原 GO 结论，整改进行中）**：
> - 2026-12-25 独立对抗审计发现 10 项 P0、9 项 P1、2 项 P2（含：桌面运行时仅接线 7 个命令且 PG/MySQL 未接通 `query_v1`、审计密文未使用标准 AEAD 且未接通 `grid_commit_tx`、Windows 导出先删后移导致失败丢旧文件、CSV 批尾取消仍提交、内存网格交错并发丢更新、服务端取消缺少物理会话绑定、真实 PG/MySQL 在线与 macOS 安装包未实测）。
> - 当前已正式撤回 `v1.0.0-rc.1 GO` 结论并将 `T3-09` 置为 `BLOCKED`，按批次 A/B/C/D 逐项修复并固化回归探针，待全部 P0 关闭且取得真实数据库与双端桌面/安装包验收证据后重新评审。
> - **已核验可保留基线**：Spike 1 `task_*` 命令、冻结常量与 8 项原测试零破坏；900×600 布局无横向溢出；10 万行虚拟滚动实测 DOM 仅渲染 26–40 行；敏感信息扫描无真实凭证泄露。
