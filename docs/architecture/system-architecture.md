# Rivet 系统架构设计

> 版本：0.1（基于 PRD v1.3 与 Spike 1 已落地代码）  
> 适用范围：Phase 0 / Spike 2、Spike 3 至 Phase 3 v1.0  组装基线：`docs/prd/rivet-prd-v1.3.md`、`docs/adr/0001-stream.md`、`docs/api/tasks.md`、`docs/security/capabilities.md` 以及当前 `src-tauri/src/`、`src/` 实现。

## 0. 文档状态与实现边界

本文同时描述两类内容：

- **已实现基线**：当前仓库已经存在并由测试覆盖的 Spike 1 行为。其真实符号包括 `TaskManager`、`TaskStartRequest`、`TaskAckRequest`、`TaskCancelRequest`、`StreamEvent`、`ValueEnvelope`、`StreamSink`、`AclPolicy`，以及 `MAX_IN_FLIGHT = 4`、`MAX_ROWS_PER_CHUNK = 500`、`MAX_CHUNK_BYTES = 256 * 1024`。
- **目标架构**：为 Spike 2、Spike 3、Phase 1、Phase 2、Phase 3 增加的驱动、安全、存储和 UI 设计。目标架构未被当前代码实现时，使用“计划”“目标”“必须新增”等措辞，不把它写成现状。

当前 Spike 1 只允许单条只读 SQLite `SELECT`/`WITH` 查询，使用每任务独立 OS worker 线程打开只读连接；尚未实现 MySQL、PostgreSQL、写事务、`keyring`、`MaskingPolicy`、`rivet_meta.db` 或导入导出任务。

## 1. 架构目标、核心不变量与非目标边界

### 1.1 架构目标

Rivet 的核心目标是让桌面端数据库操作同时满足以下条件：

1. 查询结果可以在 10 万行级别持续传输而不把未消费数据无限堆积在 Rust 或 WebView 内存中。
2. 64 位整数、无符号整数和任意精度小数在 Rust、IPC、TypeScript、排序、编辑回写之间保持可验证的文本精度。
3. 生产环境的只读、解锁、SQL 语法判定和 PII 脱敏由 Rust 数据层与数据库权限共同约束，UI 只负责表达状态。
4. macOS 与 Windows 对同一个 IPC 契约、状态机和安全判定给出相同结果；平台差异只存在于窗口、快捷键、凭证库和文件选择器适配层。
5. 任何异步任务都能被定位、取消、回收，并且每个任务最多且最终只产生一个终态。

### 1.2 硬性不变量

| 编号 | 不变量 | 验证位置 |
| --- | --- | --- |
| I-01 | 每个 `task_id` 绑定 `window_label`、`webview_label`、规范化 `origin`、`owner_id`、`conn_generation`；任何一个字段不匹配都拒绝操作。 | `AclPolicy::validate_caller`、`TaskControl::verify_owner`，未来所有写/导入/导出命令复用同一校验。 |
| I-02 | 流式任务的终态只能是 `Completed`、`Cancelled` 或 `Failed` 之一；同一任务只发送一次 `Terminal`。 | `TaskInner.terminal_emitted` 与 `emit_terminal_once`；目标架构使用显式 `TaskState`。 |
| I-03 | 发送中的未确认块不超过 `MAX_IN_FLIGHT = 4`；每块最多 `MAX_ROWS_PER_CHUNK = 500` 行，最终 JSON 字节数不超过 `MAX_CHUNK_BYTES = 262_144`。 | `wait_for_credit`、`flush_chunk`、Rust 集成测试。 |
| I-04 | ACK 是累计、递增、不可重放的：只接受 `next_expected_ack <= ack_seq < next_sent_seq`；重复、超前、伪造 ACK 不释放额度。 | `TaskManager::ack_task`。 |
| I-05 | SQLite `Connection` 只属于创建它的 OS worker；Tokio/Tauri 异步层不持有 `Connection` 借用，也不跨线程共享裸连接。 | `open_readonly_worker_conn`、`run_sqlite_worker`；Spike 2/3 的服务端驱动遵循相同租约边界。 |
| I-06 | IPC 中的 `i64`、`u64`、`DECIMAL`、UUID 和时间戳不经过 JavaScript `Number`；精确值使用字符串或带标签的 envelope。 | `ValueEnvelope`、前端 `BigInt`/字符串处理、类型回写测试。 |
| I-07 | 生产写操作必须同时满足后端只读状态、连接代次、短期 `WriteCapability`、作用域和单调时钟未过期。UI 禁用按钮不构成授权。 | Phase 2 `CapabilityStore`、driver 写入口与集成测试。 |
| I-08 | PII 先在 Rust 结果管线处理，再进入网格、SQL 结果、复制、导出、FK Peek、AI 上下文；任何视图层的“再次脱敏”都不能替代数据层脱敏。 | Phase 2 `MaskingPolicy` 与出口矩阵测试。 |
| I-09 | 凭证只在系统凭证库中保存；`rivet_meta.db`、localStorage、日志、历史和错误消息只允许出现 `credential_ref`，不得出现密码或 API Key。 | `CredentialStore`、元数据库 schema、日志 redaction 测试。 |
| I-10 | 窗口销毁、标签关闭、连接重连、generation 变化都会取消或隔离旧任务；旧任务迟到事件不得更新新标签页。 | `cancel_window_tasks`、前端 task registry、generation 负例测试。 |
| I-11 | SQL 解析失败、方言不支持、无法判断是否写入或无法确定目标对象时统一 Fail-Closed；不得把“解析失败”当作“无条件操作”。 | Phase 3 `SqlGuard` 安全回归。 |
| I-12 | 本地审计与远端业务事务的原子性边界必须明确。没有同库事务或可靠 outbox 时，不宣称“审计与业务写入绝对原子”。 | `AuditSink` 设计与发布说明。 |

### 1.3 非目标边界

当前版本明确不做以下内容：

- BI 报表、复杂图表大屏、ETL 调度、复制拓扑和主从运维监控。
- Oracle、DB2、SQL Server 等首期冷门或闭源引擎。
- 把所有 SQL 方言抽象成一个“万能 SQL”并保证语义完全相同。
- 在前端实现生产安全裁决、凭证管理或原始行数据脱敏。
- 对任意 SQL 自动生成无损逆向回滚 SQL。网格编辑可以记录 before/after 并使用事务与乐观锁；任意 SQL 只提供审计与重放信息。
- 把 Tauri `Channel::send()` 当作消费 ACK。端到端背压必须由业务 ACK 协议完成。
- 在 Phase 0 交付 Redis、AI、ER、Schema Diff 的完整产品能力；这些模块按 PRD v1.3 排到 Phase 4，当前文档只为接口留出边界。

## 2. 总体分层架构与进程/线程模型

### 2.1 总体分层

```mermaid
flowchart LR
    UI[React/TS WebView\nZustand + TanStack Table/Virtual]
    IPC[Tauri 2 IPC\ninvoke + Channel]
    CORE[Rust Core\n命令校验 / TaskManager / CapabilityStore]
    DRIVERS[EngineDriver\nSQLite | MySQL | PostgreSQL]
    META[(rivet_meta.db)]
    KEYRING[(macOS Keychain\nWindows Credential Manager)]
    DB[(远端数据库或本地 SQLite)]
    AUDIT[(加密审计 / outbox)]

    UI -->|Request / ACK / cancel| IPC
    IPC --> CORE
    CORE -->|结果分块| IPC
    IPC --> UI
    CORE --> DRIVERS
    CORE --> META
    CORE --> KEYRING
    DRIVERS --> DB
    CORE --> AUDIT
```

当前 Spike 1 的实际路径是：`src/main.tsx` -> `src/stream.ts` -> `src/ipc.ts` -> `commands.rs` -> `TaskManager` -> `sqlite.rs`。`TaskManager` 直接创建专属 worker 线程，worker 打开只读 SQLite 连接并通过 `StreamSink` 向 Tauri `Channel` 投递 `StreamEvent`。

Phase 1 仍可以保留这条路径，先把 SQLite 查询封装成 `EngineDriver::Sqlite`。Phase 2/3 将在 `TaskManager` 和 driver 之间加入连接租约、SQL Guard、MaskingPolicy、写 capability 和审计管线，而不是让前端直接调用数据库库。

### 2.2 进程边界

Rivet 是一个 Tauri 应用，通常包含一个原生进程和一个或多个 WebView 渲染进程。本文使用“WebView 渲染进程”和“Rust Core 进程”描述边界：

- WebView 只负责 UI、用户输入、可见状态、虚拟化渲染和协议消费。
- Rust Core 负责数据库连接、SQL 解析和执行、精度转换、凭证、文件句柄、任务取消、审计与权限。
- WebView 传入的 `ownerId`、`connGeneration`、SQL 和路径均是不可信输入。窗口 label、webview label 和 URL 必须由 Rust 从 `WebviewWindow` 读取。
- Rust 返回的 error 不能包含密码、完整 URI、原始 secret 或未脱敏 SQL 参数。

### 2.3 Tokio 与独占 OS Worker

Tauri 运行时承载命令入口和异步任务调度。未来服务端驱动使用 Tokio 连接池，但 SQLite 仍遵守独占 OS worker 规则：

1. Tauri command 在短时间内完成 ACL、SQL 解析和任务注册，不在命令线程执行长查询。
2. `TaskManager` 生成一个 `TaskControl`，把拥有所有权的 `QueryRequest`、`TaskControl` 和 `StreamSink` 移入 worker。
3. worker 在线程内打开 `rusqlite::Connection`，保存 `InterruptHandle`，执行查询、组装 envelope、等待 credit、投递 chunk。
4. cancel 同时设置 `cancel_requested`、调用 `InterruptHandle::interrupt()`、唤醒 `Condvar`。worker 退出后才写入 tombstone 并减少 `active_workers`。
5. Tokio 不应持有 `Rows<'_>`、`Statement<'_>` 或借用 `Connection` 的 future。跨边界消息必须是 `String`、数值、`Vec` 或其他 owned 类型。

```mermaid
sequenceDiagram
    participant W as WebView
    participant T as Tauri command
    participant M as TaskManager
    participant O as SQLite OS Worker
    participant C as SQLite Connection

    W->>T: task_start(request, Channel)
    T->>M: validate CallerContext + register task
    M->>O: move owned request/control/sink
    O->>C: open_readonly_worker_conn()
    O->>M: register InterruptHandle
    loop while rows remain and credit available
        O->>C: read row
        O->>O: ValueEnvelope + chunk size check
        O->>W: Channel Chunk(seq)
        W->>T: task_ack(seq)
        T->>M: release cumulative credit
    end
    W->>T: task_cancel(task_id)
    T->>M: interrupt + notify Condvar
    M-->>O: cancel_requested
    O->>C: interrupt / drop connection
    O->>W: Terminal(Cancelled)
```

### 2.4 MySQL / PostgreSQL 连接池与控制连接

服务端关系库不把查询连接和取消控制连接混为一谈：

| 连接 | 用途 | 约束 |
| --- | --- | --- |
| `query_pool` | 普通 ping、schema、只读查询、事务写入的业务连接租约 | 查询任务从池中租用独占连接；任务终结或取消确认后归还。写事务不得与取消控制连接共享会话状态。 |
| `control_pool` | MySQL `KILL QUERY` 或 PostgreSQL `pg_cancel_backend` | 只执行固定取消语句；连接池配置为短超时；不允许任意 SQL 复用。 |
| `lease` | `conn_id + conn_generation + task_id + backend identity` | 任务中途不能换连接；重连或 generation 变化立即使旧 lease 失效。 |
| `write_session` | 通过 capability 才能获取的写会话 | 默认只读；租约到期、断线、窗口切换或 capability 撤销后回收。 |

MySQL 取消必须先通过任务 lease 记录的 processlist id 和连接指纹核对目标，再由控制连接执行 `KILL QUERY`；取消信号发出后，查询 worker 仍需等待结果确认，必要时回滚并重置连接。PostgreSQL 取消必须核对 backend PID、数据库/用户/连接指纹和角色权限，再调用 `pg_cancel_backend`；不能把“拥有 `pg_signal_backend`”作为所有用户的默认前提。SQLite 使用同一连接的 `InterruptHandle`。

## 3. 多引擎驱动抽象设计

### 3.1 不暴露 `sqlx::Database`

`sqlx::Database` 含大量关联类型和约束，业务层无法安全地把它作为动态 trait 对象。Rivet 的业务代码不应出现 `dyn sqlx::Database`、`dyn Pool<DB>` 或引擎特有的行类型。SQLx、`rusqlite` 或其他驱动只存在于具体 driver 模块内部。

业务层只依赖自有 object-safe trait 和稳定协议：

```rust
use futures_core::{Stream, stream::BoxStream};
use std::{future::Future, pin::Pin};

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, DriverError>> + Send + 'a>>;

pub trait RivetDriver: Send + Sync {
    fn kind(&self) -> EngineKind;
    fn capabilities(&self) -> DriverCapabilities;
    fn ping(&self, lease: ConnectionLease) -> BoxFuture<'_ , PingInfo>;
    fn schema_snapshot(&self, lease: ConnectionLease) -> BoxFuture<'_, SchemaSnapshot>;
    fn query_stream(
        &self,
        lease: QueryLease,
        request: QueryRequest,
        cancel: CancelToken,
        sink: Arc<dyn RowChunkSink>,
    ) -> BoxFuture<'_, QuerySummary>;
    fn execute_tx(
        &self,
        lease: WriteLease,
        request: TxWriteRequest,
        capability: &WriteCapability,
    ) -> BoxFuture<'_, TxResult>;
    fn cancel(&self, lease: QueryLease, handle: CancelHandle) -> BoxFuture<'_, CancelResult>;
}
```

这里的 `BoxFuture` 只把结果生命周期绑定在 driver 自身；`QueryRequest`、chunk 和错误均为 owned。`RivetDriver` 的方法不返回具体的 `sqlx::Row`、`rusqlite::Rows` 或引擎池类型。

### 3.2 Enum Dispatch

```rust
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

`EngineDriver` 是连接注册表的真实拥有者。连接注册表保存 `conn_id`、engine、非敏感配置、`credential_ref` 和当前 `conn_generation`；secret 只在 driver 创建会话时从 Keyring 短暂读取，不写回注册表。

### 3.3 能力矩阵

```rust
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct DriverCapabilities {
    pub supports_transactions: bool,
    pub supports_read_only_session: bool,
    pub supports_keyset_paging: bool,
    pub supports_cancel: bool,
    pub supports_server_explain_json: bool,
    pub supports_savepoints: bool,
    pub supports_decimal_text: bool,
    pub supports_unsigned_int: bool,
}
```

| 能力 | SQLite | MySQL | PostgreSQL |
| --- | --- | --- | --- |
| 只读连接/事务 | `SQLITE_OPEN_READ_ONLY` + `PRAGMA query_only=ON` | `SET SESSION TRANSACTION READ ONLY` 或只读角色 | `SET TRANSACTION READ ONLY` 或只读角色 |
| 查询取消 | `InterruptHandle` | 控制连接 `KILL QUERY`，随后回滚/重置 | PID + 连接指纹 + `pg_cancel_backend` |
| 精确 DECIMAL | 通过原始文本/受控 TEXT 方案 | `DECIMAL` 原始文本 | `NUMERIC` 原始文本 |
| JSON | TEXT/JSON1 依赖 | JSON 原始文本 | JSON/JSONB 原始文本或二进制按需解码 |
| 迁移 DDL | 独立 SQLite planner | MySQL planner | PostgreSQL planner |
| Keyset 分页 | 支持，但按主键/复合键生成 | 支持 | 支持 |

### 3.4 连接生命周期与 generation 租约

```rust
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
    pub backend_identity: Option<BackendIdentity>,
}
```

规则：

1. 创建连接、成功重连、切换数据库、连接配置改变都会原子递增 generation。
2. 新任务必须携带当前 generation；旧任务只能收到取消或 `StaleGeneration`，不能继续发起查询、ACK、写入或导出。
3. `TaskManager` 和前端 store 都把 generation 当作任务绑定字段，而不是 UI 版本号。
4. generation 变化不复用旧连接池 lease；所有任务通过统一取消路径清理。

## 4. 流式任务与有界背压架构

### 4.1 TaskManager 状态机

当前实现用 `TaskInner.terminal_emitted` 和 `terminal_status` 防止重复终态。目标实现应把状态显式化，以便审计和并发测试：

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskState {
    Running,
    Cancelling,
    Completed,
    Cancelled,
    Failed,
}
```

```mermaid
stateDiagram-v2
    [*] --> Running: task_start 校验通过
    Running --> Completed: 数据耗尽 + 所有已发送块按协议收口
    Running --> Cancelling: task_cancel / 窗口销毁 / ACK 超时 / send 失败
    Running --> Failed: driver/解析/序列化失败
    Cancelling --> Cancelled: 引擎确认终止或 worker 已退出
    Cancelling --> Failed: 无法确认且资源回收失败
    Completed --> [*]
    Cancelled --> [*]
    Failed --> [*]
```

单一终态规则：`Terminal` 事件在 `TerminalOnce` 原子闸门内生成；状态先写入 registry，再发送事件；发送终态失败不会再次尝试向已销毁 WebView 发送，也不会生成第二个终态。

### 4.2 Chunk 与 Credit/ACK

现有代码和契约固定以下常量：

```rust
pub const MAX_ROWS_PER_CHUNK: usize = 500;
pub const MAX_CHUNK_BYTES: usize = 256 * 1024;
pub const MAX_IN_FLIGHT: u64 = 4;
pub const DEFAULT_ACK_TIMEOUT_MS: u64 = 15_000;
```

worker 规则：

1. 读取下一行前先检查 `cancel_requested`，若当前 chunk 为空则进入 `wait_for_credit`。
2. `next_sent_seq` 从 0 开始；每成功分派一个 chunk 才递增。
3. 组装时按行估算字节，达到行数或即将超出字节上限时 flush；`flush_chunk` 再对最终 JSON 序列化结果复测，超过上限则失败，不得“截断后继续发”。
4. `in_flight = next_sent_seq - next_expected_ack`。达到 4 时 worker 阻塞在 `Condvar`，不继续读取下一行，因此 `rows_read` 与内存使用保持稳定。
5. `task_ack` 只接受 `next_expected_ack <= ack_seq < next_sent_seq`，将 `next_expected_ack` 设置为 `ack_seq + 1` 并唤醒 worker。
6. ACK 超时、Channel send 失败、窗口销毁和显式取消都唤醒 `Condvar` 并进入取消路径。

```mermaid
flowchart TD
    A[worker 准备读取下一行] --> B{cancel_requested?}
    B -- 是 --> C[终止查询并发 Terminal Cancelled]
    B -- 否 --> D{in_flight < 4?}
    D -- 否 --> E[Condvar 等待 ACK / cancel / timeout]
    E --> B
    D -- 是 --> F[读取一行并转 ValueEnvelope]
    F --> G{行数或字节将超限?}
    G -- 是 --> H[flush_chunk: 序列化复测 + Channel send]
    G -- 否 --> I[追加到当前 chunk]
    H --> J[seq++ / in_flight++]
    I --> K{chunk 已达行数上限?}
    K -- 是 --> H
    K -- 否 --> A
    J --> A
```

ACK 处理必须区分三类错误：

| 请求 | 处理 |
| --- | --- |
| `ack_seq < next_expected_ack` | `InvalidAck`，重复或过期，不增加额度。 |
| `ack_seq >= next_sent_seq` | `InvalidAck`，超前或伪造，不增加额度。 |
| 合法累计 ACK | 设置 `next_expected_ack = ack_seq + 1`，释放差值数量的 credit，唤醒 worker。 |

### 4.3 超时、窗口销毁和迟到事件

- `ack_timeout_ms` 的默认值是 15 秒；Spike 1 测试显式传入 20 秒以验证 10 秒暂停稳定性。生产任务必须把超时记录到 `Terminal.reason`。
- `WindowEvent::Destroyed` 调用 `cancel_window_tasks(window.label())`。未来要按 `webview_label` 和 owner registry 进一步缩小范围，防止同一窗口的独立 session 相互影响。
- 前端 `SpikeStreamSession` 已经在 `disposed`、`taskId` 和 `connGeneration` 上丢弃迟到事件；正式 store 必须把同样规则抽成共享 task registry。
- 任务从 active map 移除后写入有限 tombstone，ACK/Cancel 只能得到“已终态”或“不存在”，不泄露其他 owner 的 task 存在性。

### 4.4 引擎取消矩阵

| 引擎 | 信号动作 | 终止确认 | 资源收口 |
| --- | --- | --- | --- |
| SQLite | 同一 worker 连接的 `InterruptHandle::interrupt()`，同时唤醒 credit `Condvar`。 | worker 返回 `OperationInterrupted` 或已观察到 `cancel_requested`。 | 丢弃 rows/statement/connection，发一次 `Cancelled`。 |
| MySQL | 控制连接核对 processlist id 与连接指纹后执行 `KILL QUERY <id>`。 | 原连接收到终止错误或查询完成；“已发信号”不能直接标记完成。 | 回滚未提交事务，必要时 reset session，再归还池。 |
| PostgreSQL | 核对 backend PID、用户/数据库/连接指纹和最小权限后调用 `pg_cancel_backend(pid)`。 | worker 收到取消错误或服务端确认；权限不足返回明确错误。 | 回滚/清理事务状态，释放 backend lease。 |

## 5. 高精度类型系统：ValueEnvelope

### 5.1 当前实现与目标扩展

当前 `src-tauri/src/protocol.rs` 的 `ValueEnvelope` 只有以下五个变体：`Null`、`Int64 { text }`、`Float64 { text }`、`Text { text }`、`Blob { byteLen, previewHex }`。Spike 1 已验证 19 位雪花 ID以 `Int64.text` 字符串透传。

Phase 2/3 必须扩展为带逻辑类型和精度元数据的协议；不能通过改变现有 `Int64` 语义来容纳无符号值或 DECIMAL：

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ValueEnvelopeV2 {
    Null {
        nullable: bool,
    },
    Int64 {
        text: String,
        signed: bool,
    },
    UInt64 {
        text: String,
    },
    Decimal {
        text: String,
        precision: Option<u16>,
        scale: Option<u16>,
    },
    Float64 {
        text: String,
        special: Option<FloatSpecial>,
    },
    Text {
        text: String,
    },
    Uuid {
        text: String,
    },
    Timestamp {
        text: String,
        offset_minutes: Option<i32>,
    },
    Json {
        text: String,
        binary: bool,
    },
    Blob {
        byte_len: u64,
        preview_hex: String,
        truncated: bool,
    },
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub enum FloatSpecial {
    NaN,
    PositiveInfinity,
    NegativeInfinity,
}
```

### 5.2 跨 IPC、排序和编辑回写规则

| 类型 | IPC 表示 | 前端排序 | 编辑回写 |
| --- | --- | --- | --- |
| `i64` | 十进制字符串 + `signed=true` | 使用 decimal comparator 或 `BigInt`，不调用 `Number`/`parseFloat`。 | Rust 校验范围后绑定为有符号整数。 |
| `u64` / BIGINT UNSIGNED | 十进制字符串 | 使用 `BigInt` 或字符串大整数库。 | 拒绝负号，范围校验失败返回 `TYPE_RANGE`. |
| DECIMAL/NUMERIC | 原始十进制字符串、precision、scale | 对齐 scale 后进行字符串/大整数比较；不得逐行截断。 | 校验 precision/scale，保留原文本或按引擎参数绑定。 |
| `NaN`/`Infinity` | `Float64.text` + `special` | 由协议定义排序顺序，不交给 JS `Number`。 | 只有引擎能力矩阵允许时写回，否则 `UNSUPPORTED_VALUE`. |
| UUID | 标准文本 | ASCII/规范化大小写比较。 | 通过 UUID 类型绑定，禁止任意字符串静默转换。 |
| TIMESTAMPTZ | ISO-8601 文本 + offset | 以 UTC instant 比较，显示层保留原时区。 | 传回原始 offset 或明确转换策略。 |
| JSON/JSONB | UTF-8 canonical text，`binary` 标记 | 文本排序只用于展示，JSON 结构比较必须显式请求。 | 先解析验证，再以 JSON 参数绑定。 |
| BLOB | 长度 + 预览；全文按需读取 | 只比较长度或 hash，不能比较截断预览。 | 默认只读；上传需要单独 capability 和大小上限。 |
| SQL NULL | `Null` | 所有比较器先处理双空相等。 | 使用 SQL `NULL` 绑定，不与空串混淆。 |

SQLite 的动态类型会把绑定到 NUMERIC affinity 的超大数字转成 REAL，因此 Spike 2 必须分别测试“原始数据库类型”“实际存储类”和“协议 envelope”。已落成 REAL 的值不能由客户端宣称可恢复为原始 38 位小数；需要用 TEXT 受控夹具验证精确传输。

## 6. 四层生产安全与零信任威胁模型

### 6.1 威胁边界

```mermaid
flowchart TB
    U[用户输入 / WebView DOM]
    G[Capability Matrix + CSP]
    C[CallerContext + generation + owner]
    S[SQL Guard / WriteCapability / MaskingPolicy]
    D[Driver 会话权限 / 只读角色 / 事务]
    DB[(数据库)]
    A[加密审计]

    U --> G --> C --> S --> D --> DB
    S --> A
    DB --> S --> A
```

威胁假设：WebView 可能被错误状态、恶意脚本、旧标签页、伪造 owner、重放 ACK、拼接 SQL、错误 URI、日志泄露或插件误用利用。Rust Core、driver、Keyring 和数据库权限都必须假设上游不可信。

### 6.2 SQL Guard（Fail-Closed）

最终安全判定必须在 Rust，前端静态提示不能放行执行。Guard 的输入是方言、连接安全状态、SQL 文本和可选绑定参数，输出只允许 `ReadOnlyPlan`、`WritePlan` 或拒绝：

```rust
pub enum SqlMode {
    ReadOnly,
    Write { capability: WriteCapability },
}

pub struct SqlAnalysis {
    pub statements: Vec<StatementRisk>,
    pub normalized_hash: String,
    pub target_objects: Vec<QualifiedName>,
}

pub trait SqlGuard: Send + Sync {
    fn analyze(
        &self,
        dialect: SqlDialect,
        sql: &str,
        mode: SqlMode,
    ) -> Result<SqlAnalysis, SqlGuardError>;
}
```

必须拒绝或单独确认：

- 任何无法完整解析的 SQL。
- 多语句拼接默认拒绝；只有未来显式脚本模式才允许，并且每条语句独立分析。
- `WITH ... INSERT/UPDATE/DELETE/MERGE` 写 CTE。
- `EXPLAIN ANALYZE`、`CALL`、`DO $$`、`PREPARE/EXECUTE`、`COPY`、`VACUUM`、危险 `MERGE`。
- `DROP`、`TRUNCATE`、无 WHERE 的 `DELETE/UPDATE`、`ALTER TABLE ... DROP COLUMN`。
- 注释、Unicode 空白、字符串字面量、方言分隔符遮蔽后的真实写操作。

解析失败绝不能让执行器得到“无条件条件”或默认 `true`。

### 6.3 WriteCapability

```rust
#[derive(Debug, Clone)]
pub struct WriteCapability {
    pub token_id: String,
    pub conn_id: String,
    pub conn_generation: ConnectionGeneration,
    pub owner_id: String,
    pub window_label: String,
    pub scopes: CapabilityScope,
    pub issued_at: Instant,
    pub expires_at: Instant,
    pub audit_id: String,
}

#[derive(Debug, Clone, Copy)]
pub struct CapabilityScope {
    pub grid_write: bool,
    pub sql_write: bool,
    pub ddl: bool,
    pub import: bool,
    pub redis_write: bool,
}

pub trait CapabilityStore: Send + Sync {
    fn unlock_prod(&self, request: UnlockRequest) -> Result<WriteCapability, SecurityError>;
    fn verify(&self, cap: &WriteCapability, required: CapabilityScope, lease: &ConnectionLease) -> Result<(), SecurityError>;
    fn revoke_connection(&self, conn_id: &str, generation: ConnectionGeneration);
}
```

实现要求：

- 令牌内容不由前端自行生成；token id 使用随机不可预测值，实际 secret 只在 Rust 内存中保存。
- 使用 `std::time::Instant` 比较过期时间，禁止使用用户可修改的墙上时钟作为唯一判定。
- 令牌绑定连接、generation、window、owner、scope 和 audit id；断线、重连、generation 变化和窗口策略切换全部撤销。
- 每次写命令在真正执行前重验，不能只在按钮渲染时验证。
- 二次认证和工单理由必须在 Rust 端记录；系统凭证库不可用时阻断，不降级为明文或单纯输入 `UNLOCK`。

### 6.4 MaskingPolicy

```rust
pub enum MaskAction {
    View,
    Copy,
    Export,
    ForeignKeyPeek,
    AiContext,
    Edit,
}

pub struct MaskingContext {
    pub conn_id: String,
    pub table: String,
    pub action: MaskAction,
    pub reveal_capability: Option<String>,
}

pub trait MaskingPolicy: Send + Sync {
    fn classify(&self, column: &ColumnMeta, value: &ValueEnvelope) -> PiiClass;
    fn mask_row(&self, ctx: &MaskingContext, row: OwnedRow) -> Result<OwnedRow, SecurityError>;
}
```

敏感列规则来自连接/表/列标注、结构化 JSON 识别和内置分类器的组合；不能只靠列名正则。查看单行明文、复制、导出、编辑、AI 上下文是不同 scope，查看授权不应自动授予其他出口。

### 6.5 Keyring、Capability Matrix 与 CSP

`rivet_meta.db` 只保存 `credential_ref`。`keyring.rs` 负责将引用映射到 macOS Keychain 或 Windows Credential Manager；密码、SSH 口令和 API Key 不进入 IPC payload、localStorage、query history 或 tracing 字段。

Tauri capability 是静态入口权限，`WriteCapability` 是业务运行时授权，二者必须同时存在。`src-tauri/capabilities/main.json` 当前仅允许 `main` 窗口的 `task_start`、`task_ack`、`task_cancel`、`spike_dataset_info`；未来新增命令必须在 permissions 文件、capability 文件、Rust `generate_handler!` 和测试中成套登记。

当前 CSP：

```text
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost;
object-src 'none'; base-uri 'none'; frame-ancestors 'none'
```

生产构建不得增加远程脚本、任意 URL 代理或无约束文件系统权限。AI 请求由 Rust 受控发出，WebView 不直接打开任意外网源。

## 7. 本地存储、可观测性与双端适配

### 7.1 本地存储隔离

当前 Spike 1 在 Tauri `app_data_dir()` 下创建 `spike_100k.db`。Phase 1 起，示例数据库、用户选择的 SQLite 数据库和元数据库必须分离：

```text
app_data_dir/
  rivet_meta.db                 # 连接元数据、查询历史、审计索引、ER 布局
  audit/                        # 加密审计分片或加密 outbox
  cache/                        # 可重建 schema/cache，不保存 secret
  temp/                         # 导入/导出临时文件，完成或取消后清理
  drivers/                      # 可选驱动缓存，不存凭证
```

`rivet_meta.db` 只保存 `credential_ref`，而不保存密码/API Key。数据库文件权限继承平台用户目录权限；导出临时文件使用随机文件名、Scoped FS 句柄和原子 rename。

### 7.2 审计与 tracing

结构化 tracing 字段建议包含：`event_name`、`task_id`、`conn_id`、`engine`、`generation`、`owner_id_hash`、`duration_ms`、`rows`、`status`、`audit_id`。以下字段必须在进入 logger 前清除或摘要化：

- password、SSH 私钥、API Key、`credential_ref` 的 secret 部分。
- 完整 URI、SQL 字面量、绑定参数、原始 PII 行。
- 数据库错误中可能回显的连接串或文件路径中的用户名。

审计记录应保存请求 hash、目标对象、scope、before/after 加密载荷（若策略允许）、结果状态和保留期。业务事务与本地审计不是天然同一事务；没有同库审计表时必须采用可靠 outbox 或明确记录“业务成功、审计落盘待补偿”的状态。

### 7.3 macOS / Windows 适配

平台适配集中在 `platform` 模块，业务层只使用抽象接口：

```rust
pub trait WindowAdapter: Send + Sync {
    fn set_environment_badge(&self, env: Environment);
    fn set_title(&self, title: &str);
    fn register_shortcut_scope(&self, scope: ShortcutScope);
}

pub trait CredentialStore: Send + Sync {
    fn put(&self, reference: &CredentialRef, secret: SecretBytes) -> Result<(), CredentialError>;
    fn get(&self, reference: &CredentialRef) -> Result<SecretBytes, CredentialError>;
    fn delete(&self, reference: &CredentialRef) -> Result<(), CredentialError>;
}
```

macOS 使用 Keychain、Command 键语义和原生标题栏适配；Windows 使用 Credential Manager、Ctrl 键语义和 Windows 11 标题栏适配。环境标识的唯一数据源是当前激活 tab 的 `conn_id`，标题栏、状态栏和内容区都订阅同一 store selector，不能各自维护环境副本。

## 8. 关键验收断言

进入 Phase 1 前必须满足：

- Rust `cargo test --locked` 通过当前 100k 流式、10 秒背压、宽行 chunk、取消、ACK、防越权测试。
- Spike 2 通过 SQLite + PostgreSQL 的 `i64/u64/DECIMAL(38)/NULL/JSONB/BLOB/TIMESTAMPTZ` 无损协议测试。
- Spike 3 通过真实 MySQL 8 和 PostgreSQL 16 的只读角色、SQL Guard、取消、连接重置、乐观锁冲突和 PII 出口测试。
- 任意新 IPC 命令都同时具有 Rust 类型、TypeScript 类型、权限声明、capability 声明、ACL 负例测试和错误码。
- macOS 与 Windows 构建结果对同一协议测试集产生相同 chunk、终态和安全判定。
