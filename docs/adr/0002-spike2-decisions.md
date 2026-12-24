# ADR-0002：Spike 2 驱动、高精度值与 IPC 协议演进

- **状态**：已采纳
- **日期**：2026-12-24
- **适用阶段**：Spike 2、Spike 3、Phase 1～Phase 3
- **替代/依赖**：承接 [ADR-0001](0001-stream.md)，不得破坏 Spike 1 的 `task_*` 流式契约
- **基线文件**：`docs/prd/rivet-prd-v1.3.md`、`docs/architecture/system-architecture.md`、`docs/architecture/detailed-design.md`

## 1. 决策摘要

Rivet 进入 Spike 2 前冻结三项架构决策：

1. PostgreSQL 使用 `sqlx + Tokio + rustls`，业务层只依赖 Rivet 自有 object-safe `RivetDriver`，不暴露 `dyn sqlx::Database`。
2. IPC 的高精度数值始终以字符串或带标签的 `ValueEnvelope` 传输；Rust 内部使用 `BigDecimal` 比较和绑定，严禁经过 `f64`。SQLite 发生隐式 `REAL` 退化时必须标记 `precision_unknown`。
3. Spike 1 的 `task_start`、`task_ack`、`task_cancel` 及其 `Task*Request/Response`、`StreamEvent` 契约冻结；新查询能力使用显式版本的 `query_v1_*` 命令，不在旧命令上追加破坏性字段。

## 2. 背景与约束

当前仓库已实现 Spike 1：

- `src-tauri/src/protocol.rs` 定义 `ValueEnvelope`、`TaskStartRequest`、`TaskAckRequest`、`TaskCancelRequest`、`StreamEvent` 及常量。
- `src-tauri/src/tasks.rs` 实现 `TaskManager`、专属 SQLite worker、`InterruptHandle`、Credit/ACK 和 ACL。
- `src-tauri/src/commands.rs` 暴露 `spike_dataset_info`、`task_start`、`task_ack`、`task_cancel`。
- `src-tauri/tests/{acl.rs,cancel.rs,stream.rs}` 覆盖 ACL、取消、100,000 行流式传输、ACK 背压、宽行分块和单一终态。

冻结的 Spike 1 常量：

```rust
pub const MAX_IN_FLIGHT: u64 = 4;
pub const MAX_ROWS_PER_CHUNK: usize = 500;
pub const MAX_CHUNK_BYTES: usize = 256 * 1024;
pub const DEFAULT_ACK_TIMEOUT_MS: u64 = 15_000;
```

当前 `src-tauri/Cargo.toml` 只有 Tauri、Serde、SQLite、`thiserror`、`uuid` 等依赖，没有 PostgreSQL 驱动、Tokio 显式依赖、`BigDecimal`、Keyring 或 SQL parser。以下决策因此既规定目标架构，也规定增量落地顺序。

## 3. 决策一：PostgreSQL 驱动栈

### 3.1 方案

新增并锁定以下依赖组合（已在 `src-tauri/Cargo.lock` 中验证锁定：`sqlx 0.8.6`、`tokio 1.55.0`、`bigdecimal 0.4.11`、`chrono 0.4.46`、`rustls 0.23.49`）：

```toml
sqlx = { version = "0.8", default-features = false, features = [
  "runtime-tokio-rustls",
  "postgres",
  "bigdecimal",
  "uuid",
  "chrono",
  "json",
] }
tokio = { version = "1", features = [
  "macros",
  "rt-multi-thread",
  "sync",
  "time",
] }
bigdecimal = { version = "0.4", features = ["serde"] }
chrono = { version = "0.4", features = ["serde"] }
```

具体版本必须通过 `cargo check --locked`、`cargo test --locked` 和双端 CI 验证后写入 `Cargo.toml` 与 `Cargo.lock`；禁止使用未锁定的浮动依赖。

业务层使用：

- `EngineKind::{Sqlite, Postgres, Mysql}`。
- `EngineDriver::{Sqlite, Postgres, Mysql}`。
- object-safe `RivetDriver`。
- `ConnectionRegistry`、`ConnectionLease`、`QueryLease` 和 `conn_generation`。

`sqlx::PgPool`、`PgConnection`、PostgreSQL 行类型和 TLS 细节只能出现在 `src-tauri/src/drivers/postgres.rs` 及其私有辅助模块。上层不得出现 `dyn sqlx::Database`、`dyn Pool<DB>` 或具体 `sqlx::Row`。

PostgreSQL 连接必须拆分为：

- `query_pool`：业务查询、schema 拉取和事务执行。
- `control_pool`：只调用固定的 `pg_cancel_backend` 查询，用于取消，不接受任意 SQL。

查询租约必须保存 backend PID、数据库、用户和连接指纹。取消前核验 PID/权限/指纹；取消后确认服务端结果、回滚事务并清理连接状态。

### 3.2 取舍

选择 `sqlx` 的原因：

- Tokio 原生异步连接池适配 Tauri 2 Rust Core。
- PostgreSQL、JSONB、UUID、时间类型和 `BigDecimal` 有成熟类型映射。
- 连接池、事务和取消控制可以在同一 Rust 运行时内统一管理。

接受的代价：

- SQLx 的 `Database` 关联类型不适合动态 trait，必须使用 Rivet 自有 object-safe 抽象和 Enum Dispatch。
- TLS、连接池、取消和事务状态需要更多集成测试。
- `rust-version = 1.77` 约束可选 SQLx 版本，升级必须同步验证 Cargo.lock 和双端 CI。

### 3.3 硬约束

1. 不得把 `sqlx::Database` 暴露到 `RivetDriver` 或 IPC。
2. 不得用业务查询连接执行取消控制 SQL。
3. 不得仅凭“取消信号已发出”就发射 `Completed`；必须区分 `Signaled` 与服务端确认终止。
4. `conn_generation` 变化时，旧 `QueryLease`、旧任务和旧 `WriteCapability` 立即失效。
5. 没有 `RIVET_TEST_PG_URL` 时，PostgreSQL 真实库测试允许显式跳过；单元、SQLite 和安全负例测试仍必须通过。

## 4. 决策二：高精度数值表示

### 4.1 方案

IPC 层使用带标签的 `ValueEnvelopeV2`：

- `Int64 { text: String }`
- `UInt64 { text: String }`
- `Decimal { text: String, precision: u16, scale: i16 }`
- `Float64 { text: String, special: Option<FloatSpecial> }`
- `Uuid`
- `Timestamp`
- `Json`
- `Blob`
- `Null`

Rust 内部规则：

- `i64`、`u64`、BIGINT 以十进制文本校验范围。
- `DECIMAL/NUMERIC` 使用 `BigDecimal` 解析、比较、排序和参数绑定。
- `NaN`、`Infinity` 只能通过协议定义的 `FloatSpecial` 传输；不交给 JavaScript `Number`。
- JSON/JSONB 使用 canonical UTF-8 文本和显式 `binary` 标记。
- BLOB 的预览文本与实际字节长度分离，默认不把完整二进制送入网格。

SQLite 的动态类型必须记录来源信息。当 SQLite 值实际以 `REAL` 返回、无法证明其仍保持原始整数或任意精度小数时，封装为带 `precision_unknown = true` 的数值变体；不得伪装成精确 `Int64` 或 `Decimal`。

### 4.2 取舍

选择“IPC 字符串 + Rust `BigDecimal`”可以避免 JavaScript `Number`、`parseFloat()`、`f64` 中转造成的 53 位截断和小数舍入。代价是排序、比较和编辑回写需要显式 comparator、范围校验和类型错误映射。

### 4.3 硬约束

1. `BIGINT`、`DECIMAL/NUMERIC`、UUID、时间戳不得经过 `f64`、JavaScript `Number` 或 `parseFloat()`。
2. 前端只能使用字符串比较器、`BigInt`（仅适用于已确认整数）或后端排序；不得把原始值强转为浮点。
3. `precision_unknown` 只能降低能力：允许展示和导出标记值，禁止无提示的精确编辑回写。
4. 每种 envelope 变体必须有 Rust round-trip、TypeScript decode 和负例测试。
5. Spike 1 的 `ValueEnvelope` 语义保持不变；`ValueEnvelopeV2` 通过新 `query_v1_*` 契约引入。

## 5. 决策三：IPC 协议演进

### 5.1 冻结旧契约

以下命令和类型视为 Spike 1 ABI/API 基线：

- `spike_dataset_info`
- `task_start`
- `task_ack`
- `task_cancel`
- `TaskStartRequest`
- `TaskStartResponse`
- `TaskAckRequest`
- `TaskAckResponse`
- `TaskCancelRequest`
- `CancelAck`
- `StreamEvent`
- `TaskError`

不得为了支持 PostgreSQL、版本字段或 `ValueEnvelopeV2` 而修改旧字段、旧 JSON 标签、旧常量或旧错误行为。所有现有回归测试必须保持通过。

### 5.2 新契约

新增命令采用明确版本前缀：

- `query_v1_start`
- `query_v1_ack`
- `query_v1_cancel`

新请求统一携带：

- `protocol_version: 1`
- `conn_id`
- `generation`
- `owner_id`
- `sql` 或分页/导出参数

新流事件使用独立的 `QueryStreamEventV1`，内部可以复用 Credit/ACK 算法，但不能让旧 `StreamEvent` 隐式改变 JSON 形状。新协议仍必须遵守：

```text
MAX_IN_FLIGHT = 4
MAX_ROWS_PER_CHUNK = 500
MAX_CHUNK_BYTES = 256 * 1024
DEFAULT_ACK_TIMEOUT_MS = 15_000
```

### 5.3 兼容策略

1. `task_*` 只服务 Spike 1 SQLite 夹具，永久保留直到明确发布协议 v2。
2. `query_v1_*` 是后续真实驱动、分页、MaskingPolicy 和导入导出的唯一入口。
3. 前端 `src/ipc.ts` 同时保留旧封装和新 `queryV1*` 封装。
4. Capability/permission、`generate_handler!`、Rust command、TS 类型和测试必须成套增加。
5. 任何协议字段删除或语义变更都必须新增 ADR 和版本号，不允许“顺便修改”。

## 6. 后续编码顺序

1. 先完成 `ValueEnvelopeV2`、Decimal comparator、SQLite `precision_unknown` 和协议类型。
2. 再接入 PostgreSQL `sqlx` driver、query/control pool 和真实库 round-trip。
3. 最后把 SQL Guard、WriteCapability、MaskingPolicy、MetaStore 和 UI 接到 `query_v1_*`；旧 `task_*` 不迁移、不改写。

## 7. 结果与未决事项

本 ADR 不承诺具体 SQLx 小版本、不承诺 PostgreSQL 取消在所有托管云权限模型下可用，也不把 `precision_unknown` 变成可自动修复的精度信息。具体版本、云权限差异和 fallback 行为由对应实现任务与集成测试记录。

## 8. M0 Spike 2/3 闸门验收记录（2026-12-25）

- **结论**：**GO（准入 Phase 1 / M1）**。
- **锁定依赖版本（`src-tauri/Cargo.lock`）**：`sqlx 0.8.6`（`runtime-tokio-rustls` + `postgres` + `bigdecimal` + `uuid` + `chrono` + `json`）、`tokio 1.55.0`、`bigdecimal 0.4.11`、`chrono 0.4.46`、`rustls 0.23.49`、`keyring 3.6.3`（`apple-native` + `windows-native`）。
- **验证命令与实测结果**：
  - `cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check`：PASS
  - `cargo clippy --locked --offline --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`：PASS（0 warnings）
  - `cargo check --locked --offline --manifest-path src-tauri/Cargo.toml --bins`：PASS
  - `cargo test --locked --offline --manifest-path src-tauri/Cargo.toml -- --nocapture`：PASS（**28 / 28 通过**，含 `protocol_v1` 2、`acl` 1、`cancel` 4、`stream` 3、`value_envelope` 4、`postgres_integration` 2、`query_v1` 3、`sql_guard` 6、`security_capability` 3）
  - `.\node_modules\.bin\tsc.cmd --noEmit`：PASS
  - `.\node_modules\.bin\vite.cmd build`：PASS（549ms）
- **真实数据库跳过规则（CI-Safe Skip Rule）**：
  - `postgres_integration::postgres_high_precision_round_trip_fixture` 在未设置环境变量 `RIVET_TEST_PG_URL` 时输出 `[SKIPPED] RIVET_TEST_PG_URL is not set; skipping live PostgreSQL round-trip integration test.` 并安全通过，保证无真实数据库 CI 仍全绿；提供 `RIVET_TEST_PG_URL` 后自动在事务内执行 `BIGINT`/`NUMERIC(38,18)`/`UUID`/`TIMESTAMPTZ`/`JSONB`/`BYTEA` 完整 round-trip 并回滚清理。
- **冻结契约守恒**：Spike 1 `task_*` 命令、类型与全部 8 项原测试零修改、全绿通过。

