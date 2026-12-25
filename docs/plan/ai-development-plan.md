# Rivet AI 开发工具逐任务执行计划

> **用途**：供 Codex、Claude Code、Antigravity、Cursor 等 AI 编程工具按单任务闭环执行。  
> **基线**：`docs/prd/rivet-prd-v1.3.md`、`docs/architecture/system-architecture.md`、`docs/architecture/detailed-design.md`、`docs/adr/0001-stream.md`、`docs/adr/0002-spike2-decisions.md`、`docs/api/tasks.md`、`docs/security/capabilities.md` 及当前源码/测试。  
> **当前状态**：Spike 1 已完成；以下任务是后续 M0～M4 计划。  
> **单任务预算**：每张任务卡目标为一次 15～45 分钟 AI 会话完成；若超出预算，必须拆成新任务，不得扩大 Scope。

## 1. AI 开发工具全局执行铁律（Agent Guardrails）

### 1.1 不可违反的红线

1. **不得修改 Spike 1 冻结契约**：`task_start`、`task_ack`、`task_cancel`、`spike_dataset_info`、`Task*Request/Response`、`StreamEvent`、`TaskError` 和现有 `src-tauri/tests/{acl.rs,cancel.rs,stream.rs}` 语义不得被新功能顺手改写。
2. **不得暴露 `dyn sqlx::Database`**：业务层只能使用 `RivetDriver`、`EngineDriver`、`ConnectionLease`、`QueryLease` 等 Rivet 类型。
3. **不得发生精度降级**：BIGINT、`i64`、`u64`、DECIMAL/NUMERIC、UUID、TIMESTAMPTZ 不得经过 `f64`、JavaScript `Number`、`parseFloat()` 或隐式 JSON 数字；使用 `ValueEnvelopeV2` 和字符串。
4. **不得伪装 SQLite REAL 精度**：无法证明值仍保持精确整数/小数时必须携带 `precision_unknown = true`，禁止静默转换为 `Int64` 或精确 `Decimal`。
5. **不得落盘密钥**：密码、SSH 私钥/口令、AI API Key 不得进入 `localStorage`、日志、`query_history`、`rivet_meta.db`、错误消息或普通 IPC 字段；只保存 `credential_ref`。
6. **不得把 UI 当安全边界**：只读、写入、SQL Guard、MaskingPolicy、CapabilityStore 必须在 Rust 执行点再次校验；按钮 disabled 不代表授权。
7. **不得把 `Channel::send()` 当消费 ACK**：端到端背压必须继续使用业务 Credit/ACK；常量固定为 `MAX_IN_FLIGHT = 4`、`MAX_ROWS_PER_CHUNK = 500`、`MAX_CHUNK_BYTES = 256 * 1024`、`DEFAULT_ACK_TIMEOUT_MS = 15_000`。
8. **不得复用错误连接取消查询**：PostgreSQL 使用独立 control pool + `pg_cancel_backend`；MySQL 使用独立 control pool + `KILL QUERY`；SQLite 使用同一 worker 连接的 `InterruptHandle`。
9. **不得默认允许多语句**：解析失败、写 CTE、`EXPLAIN ANALYZE`、`CALL`、`DO $$`、`PREPARE/EXECUTE`、危险 `MERGE`、`COPY`、`VACUUM` 等必须 Fail-Closed。
10. **不得无依据声称审计原子性或自动回滚**：远端业务事务和本地审计无法同库原子时，必须记录边界；任意 SQL 不承诺无损逆向回滚。
11. **不得扩大任务文件范围**：任务卡列出的 Scope 是允许改动的最小集合；需要越界时先在任务结果中报告并拆新任务。
12. **不得提交未验证的“通过”**：DoD 的每条断言都必须有命令输出、测试结果或可复现的 CI 证据。

### 1.2 环境、命令与测试约定

仓库当前 `rust-version = "1.77"`，`Cargo.lock` 是二进制应用的受控文件。Windows PowerShell 下统一使用：

```powershell
cargo fmt --all -- --check
cargo check --locked
cargo test --locked -- --nocapture
pnpm.cmd exec tsc --noEmit
pnpm.cmd build
```

真实数据库集成测试：

```powershell
$env:RIVET_TEST_PG_URL = "postgres://..."
$env:RIVET_TEST_MYSQL_URL = "mysql://..."
cargo test --locked --test postgres_integration -- --nocapture
cargo test --locked --test mysql_integration -- --nocapture
```

- 未设置 `RIVET_TEST_PG_URL` 或 `RIVET_TEST_MYSQL_URL` 时，真实库测试必须输出明确的 `ignored/skipped` 原因并退出成功；单元测试、SQLite 测试、协议测试和安全负例不得跳过。
- `pnpm.cmd build` 若因本机 `spawn EPERM` 在 Vite/esbuild 启动阶段失败，必须同时运行 `pnpm.cmd exec tsc --noEmit`，并在结果中明确标注环境阻断，不能把它写成源码通过。
- 每个任务结束都必须运行与 Scope 相关的最小测试，再运行 `cargo test --locked -- --nocapture` 或 `pnpm.cmd exec tsc --noEmit` 作为回归。

## 2. 里程碑总览与任务依赖图

| 里程碑 | 范围 | 主要出口 |
| --- | --- | --- |
| M0 | Spike 2：SQLite + PostgreSQL `ValueEnvelopeV2`；Spike 3：真实库安全护栏；协议版本化；Keyring 骨架 | 协议 round-trip、真实库可选集成、SQL Guard/取消/ACL 负例全绿 |
| M1 | Phase 1 SQLite 完整版 | `rivet_meta.db`、连接管理、网格、SQL 控制台、本地历史、双主题和快捷键 |
| M2 | Phase 2 PostgreSQL + 生产安全护栏 | PG query/control pool、只读角色/事务、WriteCapability、MaskingPolicy、乐观锁、审计、SSH/SSL |
| M3 | Phase 3 MySQL + 导入导出 + 结构设计器 / v1.0 | MySQL driver/cancel、RFC-4180、原子导出、DDL planner、双端发布 |
| M4 | Phase 4 扩展概要 | Redis、BYOK/Ollama AI、ER、Schema Diff，作为独立后续项目 |

### 2.1 并行规则

- **串行主线**：`T0-01 → T0-02 → T0-03 → T0-04 → T0-12 → T1-01 → T1-08 → T2-10 → T3-09`。
- **M0 可并行**：`T0-05/T0-06`（PG 驱动）可与 `T0-10/T0-11`（安全骨架）并行；`T0-07/T0-08`（query_v1 IPC）只能在 `T0-02` 完成后开始。
- **M1 可并行**：`T1-02`（连接）可与 `T1-04`（前端 store）并行；`T1-05` 网格必须等待 `T1-01` 和 `T1-03`。
- **M2 可并行**：`T2-02`（PG 类型）可与 `T2-04`（SQL Guard）并行；`T2-05` 依赖 `T2-04`；`T2-06/T2-07` 可在 `T2-05` 后并行。
- **M3 可并行**：`T3-03`（导入）与 `T3-04`（导出）可并行；`T3-05`（DDL）与 MySQL driver 并行，但必须复用同一 `QualifiedName`/能力矩阵。

### 2.2 Mermaid DAG

```mermaid
flowchart LR
    S1[Spike 1 DONE\n现有 task_* + Channel/ACK] --> T001[T0-01 依赖锁定与 ADR]
    T001 --> T002[T0-02 ValueEnvelopeV2/协议类型]
    T002 --> T003[T0-03 BigDecimal comparator]
    T003 --> T004[T0-04 SQLite precision_unknown]
    T002 --> T007[T0-07 query_v1 IPC 类型]
    T007 --> T008[T0-08 query_v1 commands/permissions]
    T008 --> T009[T0-09 query_v1 SQLite 流]
    T001 --> T005[T0-05 PostgreSQL driver skeleton]
    T005 --> T006[T0-06 PG round-trip fixture]
    T001 --> T010[T0-10 SQL Guard baseline]
    T001 --> T011[T0-11 Keyring/Capability scaffold]
    T004 --> T012[T0-12 M0 gate]
    T006 --> T012
    T009 --> T012
    T010 --> T012
    T011 --> T012
    T012 --> T101[T1-01 MetaStore/migrations]
    T012 --> T102[T1-02 URI/ConnectionRegistry]
    T012 --> T103[T1-03 SQLite driver/query integration]
    T101 --> T105[T1-05 Grid/keyset/virtual]
    T102 --> T104[T1-04 Zustand/task registry]
    T103 --> T105
    T104 --> T106[T1-06 SQL console/history/shortcuts]
    T105 --> T107[T1-07 SQLite UI acceptance]
    T106 --> T107
    T107 --> T108[T1-08 M1 gate]
    T108 --> T201[T2-01 PG pools/leases]
    T108 --> T202[T2-02 PG value/schema]
    T108 --> T203[T2-03 PG cancel]
    T201 --> T204[T2-04 PG read-only/Guard]
    T204 --> T205[T2-05 WriteCapability]
    T205 --> T206[T2-06 optimistic grid commit]
    T205 --> T207[T2-07 MaskingPolicy]
    T205 --> T208[T2-08 audit/keyring/SSH-SSL]
    T203 --> T209[T2-09 PG UI/integration]
    T206 --> T210[T2-10 M2 gate]
    T210 --> T301[T3-01 MySQL driver]
    T301 --> T302[T3-02 MySQL cancel/read-only]
    T210 --> T303[T3-03 CSV import]
    T210 --> T304[T3-04 atomic export]
    T210 --> T305[T3-05 DDL planner]
    T303 --> T306[T3-06 import/export UI]
    T304 --> T306
    T305 --> T307[T3-07 designer UI]
    T302 --> T308[T3-08 dual engine CI/release]
    T306 --> T308
    T307 --> T308
    T308 --> T309[T3-09 v1.0 gate]
```

并行 Agent 必须按目录分区：driver Agent 只改 `src-tauri/src/drivers/` 与对应测试；security Agent 只改 `src-tauri/src/security/` 与安全测试；frontend Agent 只改 `src/`；契约 Agent 只改 `src-tauri/src/api/`、`src/ipc.ts`、permissions/capability 和 API 文档。任何共享文件（尤其 `src-tauri/src/lib.rs`、`commands.rs`、`Cargo.toml`）采用串行合并。

## 3. 原子级任务卡片清单

### M0：Spike 2 + Spike 3

#### T0-01：锁定依赖、ADR 与协议冻结清单

- **Task ID & 目标**：T0-01；把 `docs/adr/0002-spike2-decisions.md`、Cargo 特性和 Spike 1 冻结清单变成可执行基线。
- **前置依赖（Depends On）**：Spike 1 已完成。
- **允许改动的文件范围（Scope / Files）**：`docs/adr/0002-spike2-decisions.md`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`。
- **核心接口与实现要点**：加入与 Rust 1.77 兼容的 `sqlx`（`runtime-tokio-rustls`,`postgres`,`bigdecimal`,`uuid`,`chrono`,`json`）和显式 `tokio` 特性；保留 `rusqlite` 与现有依赖；不得改 `task_*`。
- **必须守住的不变量（Do Not Break）**：`MAX_IN_FLIGHT = 4`、`MAX_ROWS_PER_CHUNK = 500`、`MAX_CHUNK_BYTES = 256 * 1024`、`DEFAULT_ACK_TIMEOUT_MS = 15_000` 不变；`Cargo.lock` 可重现。
- **自动化验证命令（Verification Commands）**：`cargo check --locked`; `cargo test --locked -- --nocapture`; `cargo fmt --all -- --check`。
- **完成定义（DoD 验收断言）**：依赖特性在 `Cargo.toml` 可见；`cargo check --locked` 成功；现有 8 项回归测试继续全绿；ADR 与实际依赖无矛盾。

#### T0-02：新增 `ValueEnvelopeV2` 与 `query_v1` 协议类型

- **Task ID & 目标**：T0-02；建立不影响旧 `protocol.rs` 的新协议模块。
- **前置依赖（Depends On）**：T0-01。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/api/mod.rs`、`src-tauri/src/api/protocol_v1.rs`、`src-tauri/src/lib.rs`（仅模块声明）、`src/ipc/query_v1.ts`。
- **核心接口与实现要点**：定义 `ValueEnvelopeV2`、`FloatSpecial`、`QueryRequest`、`PageRequest`、`PageMode`、`QueryStreamEventV1`、`QueryV1StartResponse`、`QueryV1AckRequest`、`QueryV1CancelRequest`；协议命令名固定为 `query_v1_start`、`query_v1_ack`、`query_v1_cancel`。
- **必须守住的不变量（Do Not Break）**：旧 `ValueEnvelope`、`StreamEvent` 和 `task_*` JSON 形状不变；新协议显式 `protocol_version: 1`。
- **自动化验证命令（Verification Commands）**：`cargo test --locked protocol_v1`; `pnpm.cmd exec tsc --noEmit`。
- **完成定义（DoD 验收断言）**：Rust/TS 类型字段一一对应；serde 标签与 TypeScript 联合类型一致；存在旧协议不变的快照测试。

#### T0-03：BigDecimal comparator 与绑定适配

- **Task ID & 目标**：T0-03；实现 DECIMAL/NUMERIC 的精确解析、比较、排序键和参数绑定。
- **前置依赖（Depends On）**：T0-02。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/drivers/value.rs`、`src-tauri/src/drivers/mod.rs`、`src-tauri/tests/value_envelope.rs`。
- **核心接口与实现要点**：提供 `parse_decimal_text`、`compare_decimal_text`、`bind_decimal`；内部使用 `bigdecimal::BigDecimal`；错误映射到 `ErrorCode::TYPE_RANGE`、`PRECISION_LOSS`、`UNSUPPORTED_VALUE`。
- **必须守住的不变量（Do Not Break）**：实现中不得出现 `f64`/`parse::<f64>()`；不同 scale、负零和 38 位小数比较必须稳定。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test value_envelope -- --nocapture`; `cargo clippy --locked --all-targets -- -D warnings`。
- **完成定义（DoD 验收断言）**：正负整数、小数 scale、38 位 DECIMAL、超范围和非法文本测试全部通过；源码搜索不到该模块的浮点转换。

#### T0-04：SQLite `precision_unknown` 探针

- **Task ID & 目标**：T0-04；在不改变 Spike 1 `value_ref_to_envelope` 行为的前提下，新增 V2 SQLite 类型探测。
- **前置依赖（Depends On）**：T0-03。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/sqlite.rs`、`src-tauri/src/drivers/sqlite.rs`、`src-tauri/tests/value_envelope.rs`。
- **核心接口与实现要点**：新增 `value_ref_to_envelope_v2`；SQLite `REAL` 无法证明精度时输出 `precision_unknown = true`；旧 `ValueEnvelope` 函数保持原符号和语义。
- **必须守住的不变量（Do Not Break）**：现有 100,000 行雪花 ID和 amount 测试仍使用旧 `ValueEnvelope` 并保持精确；未知精度不得被编辑回写。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test stream -- --nocapture`; `cargo test --locked --test value_envelope -- --nocapture`。
- **完成定义（DoD 验收断言）**：INTEGER/NULL/TEXT/BLOB round-trip 通过；REAL 探针带 `precision_unknown`；旧 stream 测试无回归。

#### T0-05：PostgreSQL `RivetDriver` 最小骨架

- **Task ID & 目标**：T0-05；实现只可由 `EngineDriver::Postgres` 持有的最小 PostgreSQL driver。
- **前置依赖（Depends On）**：T0-01、T0-02。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/drivers/mod.rs`、`src-tauri/src/drivers/postgres.rs`、`src-tauri/src/drivers/error.rs`、`src-tauri/src/lib.rs`（模块声明）。
- **核心接口与实现要点**：实现 `RivetDriver` 的 `kind`、`capabilities`、`connect`、`ping`、`schema_snapshot` 占位；内部使用 `sqlx::PgPool` 和 `runtime-tokio-rustls`；上层只见 `ConnectionLease`。
- **必须守住的不变量（Do Not Break）**：不得引入 `dyn sqlx::Database`；不得在该任务实现写入或取消伪逻辑；连接错误不得回显密码。
- **自动化验证命令（Verification Commands）**：`cargo check --locked`; `cargo test --locked -- --nocapture`。
- **完成定义（DoD 验收断言）**：`EngineDriver::Postgres` 可构造；无真实 URL 时编译和单元测试通过；`RivetDriver` object-safe 断言通过。

#### T0-06：PostgreSQL 高精度 round-trip fixture

- **Task ID & 目标**：T0-06；验证 PostgreSQL `BIGINT`、`NUMERIC(38,18)`、JSONB、BYTEA、TIMESTAMPTZ 的无损读取和写回。
- **前置依赖（Depends On）**：T0-03、T0-05。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/tests/postgres_integration.rs`、`src-tauri/src/drivers/postgres.rs`。
- **核心接口与实现要点**：使用 `RIVET_TEST_PG_URL`；fixture 建表/清理在测试事务内；DECIMAL 走 `BigDecimal`，JSONB/时间走 V2 envelope。
- **必须守住的不变量（Do Not Break）**：未设置 URL 时仅跳过真实库测试；不得把 SQL literal 或凭证写入失败消息。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test postgres_integration -- --nocapture`；`cargo test --locked -- --nocapture`。
- **完成定义（DoD 验收断言）**：有 URL 时所有类型 round-trip 通过；无 URL 时明确 skipped 且全仓库测试通过；不存在 f64 中转。

#### T0-07：`query_v1_*` TypeScript/Rust IPC 镜像

- **Task ID & 目标**：T0-07；建立版本化查询请求、响应和事件的完整镜像。
- **前置依赖（Depends On）**：T0-02。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/api/protocol_v1.rs`、`src/ipc.ts`、`src/ipc/query_v1.ts`、`docs/api/query-v1.md`。
- **核心接口与实现要点**：提供 `startQueryV1`、`ackQueryV1`、`cancelQueryV1`；新事件保留 `taskId`、`connGeneration`、`seq`、`byteSize` 和终态字段。
- **必须守住的不变量（Do Not Break）**：旧 `src/ipc.ts` 的 `startStreamingTask`、`ackStreamingTask`、`cancelStreamingTask` 不删除、不改签名。
- **自动化验证命令（Verification Commands）**：`pnpm.cmd exec tsc --noEmit`; `cargo test --locked protocol_v1`。
- **完成定义（DoD 验收断言）**：Rust serde JSON 与 TS 类型快照一致；协议版本字段必填；旧 IPC 调用仍能编译。

#### T0-08：注册 `query_v1_start/ack/cancel` commands 与权限

- **Task ID & 目标**：T0-08；把新 IPC 入口接入 Tauri，但先只支持 SQLite 查询路径。
- **前置依赖（Depends On）**：T0-07。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/commands/query.rs`、`src-tauri/src/commands.rs`、`src-tauri/src/lib.rs`、`src-tauri/permissions/query_v1.toml`、`src-tauri/capabilities/main.json`。
- **核心接口与实现要点**：新增 `query_v1_start`、`query_v1_ack`、`query_v1_cancel`；复用 `AclPolicy`、Credit/ACK 和 `TaskManager` 算法，但输出 V1 事件；同步更新 `generate_handler!`、capability 和 permission。
- **必须守住的不变量（Do Not Break）**：旧 capability 权限不收紧；新 command 不接受任意路径或任意远程 URL；ACL 仍绑定 window/webview/origin/owner/generation。
- **自动化验证命令（Verification Commands）**：`cargo test --locked -- --nocapture`; `cargo check --locked`; `pnpm.cmd exec tsc --noEmit`。
- **完成定义（DoD 验收断言）**：新 commands 可被 `invoke`；权限文件和 capability 一致；旧 8 项测试全绿。

#### T0-09：`query_v1` SQLite 流式适配

- **Task ID & 目标**：T0-09；让新协议在 SQLite 上复用 Spike 1 的真实背压/取消实现。
- **前置依赖（Depends On）**：T0-04、T0-08。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/tasks.rs`、`src-tauri/src/commands/query.rs`、`src-tauri/tests/query_v1.rs`。
- **核心接口与实现要点**：实现 V1 adapter；chunk 仍遵守 `MAX_IN_FLIGHT = 4`、`MAX_ROWS_PER_CHUNK = 500`、`MAX_CHUNK_BYTES = 256 * 1024`；旧 worker 不复制一份逻辑。
- **必须守住的不变量（Do Not Break）**：任务终态只能 `Completed|Cancelled|Failed`；ACK 仍拒绝重复、超前和越权序号；窗口销毁取消。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test query_v1 -- --nocapture`; `cargo test --locked --test stream -- --nocapture`。
- **完成定义（DoD 验收断言）**：V1 可传输 100,000 行；暂停 10 秒行数不增长；取消和单一终态测试通过。

#### T0-10：SQL Guard fail-closed 基线

- **Task ID & 目标**：T0-10；实现方言独立的 SQL Guard 核心接口和拒绝清单。
- **前置依赖（Depends On）**：T0-01。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/security/sql_guard.rs`、`src-tauri/src/security/mod.rs`、`src-tauri/tests/sql_guard.rs`。
- **核心接口与实现要点**：实现 `SqlDialect`、`SqlExecutionMode`、`SqlGuardRequest`、`SqlAnalysis`、`SqlGuard::analyze`；默认拒绝多语句，逐语句分析注释、Unicode 空白、写 CTE、`EXPLAIN ANALYZE`、`CALL`、`DO $$`、`PREPARE/EXECUTE`。
- **必须守住的不变量（Do Not Break）**：解析失败返回 `SQL_PARSE_FAILED` 或对应安全错误；不得以正则命中作为最终放行；前端提示不能替代 Rust 决裁。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test sql_guard -- --nocapture`; `cargo clippy --locked --all-targets -- -D warnings`。
- **完成定义（DoD 验收断言）**：多语句、注释绕过、写 CTE、危险语句负例全部拒绝；合法单条 SELECT 明确放行；每条语句独立产生分析结果。

#### T0-11：Keyring 与 `WriteCapability` 骨架

- **Task ID & 目标**：T0-11；建立凭证引用和单调时钟 capability 的可测试骨架。
- **前置依赖（Depends On）**：T0-01、T0-10。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/security/{keyring.rs,capability.rs,mod.rs}`、`src-tauri/tests/security_capability.rs`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`。
- **核心接口与实现要点**：实现 `CredentialRef`、`CredentialStore`、`CapabilityScope`、`WriteCapability`、`UnlockRequest`、`CapabilityStore`；TTL 使用 `Instant`；Keyring 不可用返回 `CREDENTIAL_STORE_UNAVAILABLE`。
- **必须守住的不变量（Do Not Break）**：secret 不进入结构化日志、meta DB 或 localStorage；generation、owner、window、scope 和 expiry 全量校验。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test security_capability -- --nocapture`; `cargo check --locked`。
- **完成定义（DoD 验收断言）**：过期、错误 generation、错误 owner、错误 scope、撤销均拒绝；Keyring mock 不保存明文到文件。

#### T0-12：M0 Spike 2/3 闸门

- **Task ID & 目标**：T0-12；汇总 Spike 2/3 验收，确认可进入 Phase 1。
- **前置依赖（Depends On）**：T0-04、T0-06、T0-09、T0-10、T0-11。
- **允许改动的文件范围（Scope / Files）**：`docs/adr/0002-spike2-decisions.md`、`docs/api/query-v1.md`、`.github/workflows/ci.yml`（若已存在）、`docs/plan/ai-development-plan.md`。
- **核心接口与实现要点**：执行协议 round-trip、SQLite/PG fixture、SQL Guard 负例、Capability 负例、旧 task 回归；记录真实库 skipped 规则。
- **必须守住的不变量（Do Not Break）**：旧 `cargo test --locked -- --nocapture` 全绿；新协议不替换旧协议；所有跳过必须有原因。
- **自动化验证命令（Verification Commands）**：`cargo fmt --all -- --check`; `cargo test --locked -- --nocapture`; `pnpm.cmd exec tsc --noEmit`; `pnpm.cmd build`。
- **完成定义（DoD 验收断言）**：所有 M0 退出条件有命令证据；CI job 可在无真实数据库时成功；失败项被列为 BLOCKED，不得标成 DONE。

### M1：Phase 1 SQLite 完整版

#### T1-01：`rivet_meta.db` MetaStore 与迁移

- **Task ID & 目标**：T1-01；实现 `MetaStore`、完整 DDL 和 checksum 迁移。
- **前置依赖（Depends On）**：T0-12。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/storage/{mod.rs,meta.rs,migrations.rs,paths.rs}`、`src-tauri/tests/meta_store.rs`。
- **核心接口与实现要点**：实现 `connections`、`saved_queries`、`query_history`、`audit_records`、`pii_rules`、`er_layouts`、`meta_migrations`；仅保存 `credential_ref`，不保存密码/API Key/完整 URI。
- **必须守住的不变量（Do Not Break）**：`BEGIN IMMEDIATE`、版本单调递增、checksum 不匹配阻断；迁移失败回滚；外键策略与详细设计一致。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test meta_store -- --nocapture`; `cargo test --locked -- --nocapture`。
- **完成定义（DoD 验收断言）**：空库初始化、重复启动、升级、checksum 损坏、失败回滚测试全部通过；数据库扫描不到明文 secret。

#### T1-02：URI 安全解析与 `ConnectionRegistry`

- **Task ID & 目标**：T1-02；实现 `connection_parse_uri` 和 `conn_generation` 生命周期。
- **前置依赖（Depends On）**：T0-12、T1-01。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/drivers/lease.rs`、`src-tauri/src/api/connection.rs`、`src-tauri/src/commands/connection.rs`、`src-tauri/tests/connection.rs`。
- **核心接口与实现要点**：实现 `ParseUriRequest`、`ParsedConnection`、`ConnectionRegistry`、`ConnectionLease`、`ConnectionGeneration`；非法 `%` 返回 `INVALID_URI`，错误不回显密码。
- **必须守住的不变量（Do Not Break）**：generation 初始为 1；重连/凭证变化递增并撤销旧 task/capability；`credential_ref` 与 secret 分离。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test connection -- --nocapture`; `cargo check --locked`。
- **完成定义（DoD 验收断言）**：mysql/postgres/sqlite URI、IPv6、TLS 参数、非法百分号和密码脱敏负例通过；旧连接租约无法跨 generation 使用。

#### T1-03：SQLite `EngineDriver` 与 query_v1 真实连接

- **Task ID & 目标**：T1-03；把现有 SQLite worker 通过 `EngineDriver::Sqlite` 接入版本化查询服务。
- **前置依赖（Depends On）**：T0-09、T1-02。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/drivers/sqlite.rs`、`src-tauri/src/drivers/mod.rs`、`src-tauri/src/commands/query.rs`、`src-tauri/tests/query_v1.rs`。
- **核心接口与实现要点**：实现只读连接、schema snapshot、`InterruptHandle` cancel；保留 `open_readonly_worker_conn` 和旧 `TaskManager` 路径作为兼容层。
- **必须守住的不变量（Do Not Break）**：`rusqlite::Connection` 只在 OS worker；不放入 `Arc<Mutex<_>>` 跨线程共享；旧 stream 测试全绿。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test stream -- --nocapture`; `cargo test --locked --test query_v1 -- --nocapture`。
- **完成定义（DoD 验收断言）**：SQLite 通过 V1 查询、取消、窗口销毁和 precision_unknown 测试；无跨线程 Connection。

#### T1-04：Zustand workspace/task registry

- **Task ID & 目标**：T1-04；把 `src/main.tsx` 的临时状态迁移为可验证的 tab/connection/task store。
- **前置依赖（Depends On）**：T0-07、T1-02。
- **允许改动的文件范围（Scope / Files）**：`src/store/{workspace.ts,connection.ts,taskRegistry.ts,security.ts,selectors.ts}`、`src/main.tsx`、`src/store/*.test.ts`。
- **核心接口与实现要点**：`activeTabConnection` 是标题栏环境色标唯一数据源；关闭 tab 先 `task_cancel`，清理 `task_id + generation`；迟到事件按 `disposing/taskId/generation` 丢弃。
- **必须守住的不变量（Do Not Break）**：不得维护第二个可写 `activeConnectionId` 真相源；PROD/DEV 标识必须跟随当前 active tab。
- **自动化验证命令（Verification Commands）**：`pnpm.cmd exec tsc --noEmit`; 若已在该任务中引入前端测试 runner，再运行其明确的单测命令；未引入 runner 时以 TypeScript 编译和 store 的可执行手工断言为准。
- **完成定义（DoD 验收断言）**：切换/关闭/重连测试可重现；标题栏 selector 永远返回 active tab 对应连接；关闭 tab 不复用旧 task id。

#### T1-05：TanStack Table/Virtual + Keyset 网格

- **Task ID & 目标**：T1-05；实现 SQLite 网格的虚拟渲染、后端分页和精确值展示。
- **前置依赖（Depends On）**：T1-01、T1-03、T1-04。
- **允许改动的文件范围（Scope / Files）**：`src/grid/{DataGrid.tsx,columns.ts,keyset.ts,masking.ts}`、`src/ipc/query_v1.ts`、`package.json`、`pnpm-lock.yaml`。
- **核心接口与实现要点**：使用 TanStack Table + Virtual；页大小仅允许 `50/100/500/1000`；cursor 由 Rust 生成；BIGINT/DECIMAL 不使用 `Number`/`parseFloat`。
- **必须守住的不变量（Do Not Break）**：只渲染可见行；900px 不出现页面级横向滚动；`ValueEnvelopeV2` 原值不被 UI 改写。
- **自动化验证命令（Verification Commands）**：`pnpm.cmd exec tsc --noEmit`; `pnpm.cmd build`; Rust query_v1 集成测试。
- **完成定义（DoD 验收断言）**：10 万行滚动不生成 10 万 DOM 节点；连续滚动无重复/缺行；窄屏布局验收通过。

#### T1-06：SQLite SQL 控制台、历史和快捷键作用域

- **Task ID & 目标**：T1-06；实现 SQL tab、query_v1 执行、取消、历史脱敏和快捷键隔离。
- **前置依赖（Depends On）**：T1-03、T1-04。
- **允许改动的文件范围（Scope / Files）**：`src/sql/{SqlConsole.tsx,editor.ts,shortcuts.ts}`、`src/store/workspace.ts`、`src/ipc/query_v1.ts`、`src-tauri/src/storage/meta.rs`。
- **核心接口与实现要点**：`Mod+Enter` 执行、`Mod+W` 取消并关 tab、`Mod+K` 命令面板、`Mod+I` 仅 SQL tab；历史只保存 `statement_hash/sql_redacted`。
- **必须守住的不变量（Do Not Break）**：modal/input 捕获焦点时阻止背景执行；SQL 仍由 Rust Guard 终裁；取消后 worker 归零。
- **自动化验证命令（Verification Commands）**：`pnpm.cmd exec tsc --noEmit`; `cargo test --locked -- --nocapture`。
- **完成定义（DoD 验收断言）**：快捷键作用域单测通过；SQL literal/secret 不进入历史；取消和迟到事件不更新新 tab。

#### T1-07：SQLite 完整版 UI/性能验收

- **Task ID & 目标**：T1-07；把 M1 产品路径串起来并执行 10 万行基准。
- **前置依赖（Depends On）**：T1-05、T1-06。
- **允许改动的文件范围（Scope / Files）**：`src/`、`src-tauri/tests/`、`docs/architecture/detailed-design.md`（仅记录已验证差异）。
- **核心接口与实现要点**：验证内置示例库、网格、SQL 控制台、历史、主题、快捷键和任务清理；不引入 PG/MySQL 功能。
- **必须守住的不变量（Do Not Break）**：旧 `task_*` 回归测试零破坏；Rust 安全判断不下沉到 React；无明文凭证。
- **自动化验证命令（Verification Commands）**：`cargo test --locked -- --nocapture`; `pnpm.cmd exec tsc --noEmit`; `pnpm.cmd build`。
- **完成定义（DoD 验收断言）**：10 万行流式、滚动、取消、窗口销毁、900px 布局和标题环境色标均有可复现证据；失败环境限制单独标注。

#### T1-08：M1 闸门

- **Task ID & 目标**：T1-08；确认 SQLite 完整版可作为 PostgreSQL 生产护栏的 UI/存储基线。
- **前置依赖（Depends On）**：T1-07。
- **允许改动的文件范围（Scope / Files）**：`.github/workflows/ci.yml`、`docs/plan/ai-development-plan.md`、`docs/adr/`（仅新增必要 ADR）。
- **核心接口与实现要点**：固定 CI 顺序：fmt → check → Rust tests → tsc → Vite build；记录 Windows/macOS 双端差异。
- **必须守住的不变量（Do Not Break）**：无真实数据库也必须全绿；禁止把 Vite `spawn EPERM` 误报为 TypeScript 失败。
- **自动化验证命令（Verification Commands）**：CI 等价命令：`cargo fmt --all -- --check`; `cargo test --locked -- --nocapture`; `pnpm.cmd exec tsc --noEmit`; `pnpm.cmd build`。
- **完成定义（DoD 验收断言）**：M1 退出表逐条通过；所有 BLOCKED 项有 owner 和重试命令；Progress Board 更新为 DONE。

### M2：Phase 2 PostgreSQL + 生产安全护栏

#### T2-01：PostgreSQL query/control pool 与 lease

- **Task ID & 目标**：T2-01；实现真实 `PgPool`、连接租约和 backend identity。
- **前置依赖（Depends On）**：T1-08、T0-05。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/drivers/postgres.rs`、`src-tauri/src/drivers/lease.rs`、`src-tauri/src/drivers/mod.rs`、`src-tauri/tests/postgres_integration.rs`。
- **核心接口与实现要点**：分离 `query_pool` 与 `control_pool`；`ConnectionLease` 携带 `conn_id + generation`；`QueryLease` 携带 task/backend identity。
- **必须守住的不变量（Do Not Break）**：控制连接只执行固定取消 SQL；连接配置和 `credential_ref` 不含 secret；generation mismatch 返回 `STALE_GENERATION`。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test postgres_integration -- --nocapture`; `cargo test --locked -- --nocapture`。
- **完成定义（DoD 验收断言）**：有 URL 时 query/control pool 可连接；租约失效测试通过；无 URL 时明确跳过。

#### T2-02：PostgreSQL ValueEnvelopeV2/schema 映射

- **Task ID & 目标**：T2-02；完成 PG 类型到 `ValueEnvelopeV2` 的精确映射和 schema snapshot。
- **前置依赖（Depends On）**：T0-03、T0-06、T2-01。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/drivers/postgres.rs`、`src-tauri/src/api/schema.rs`、`src-tauri/tests/postgres_integration.rs`。
- **核心接口与实现要点**：覆盖 BIGINT、NUMERIC、UUID、TIMESTAMPTZ、JSONB、BYTEA、NULL；返回 `SchemaSnapshot { schema_hash, tables }`。
- **必须守住的不变量（Do Not Break）**：NUMERIC 使用 `BigDecimal`；时间保留时区；JSONB 不经过 lossy stringify；BLOB 预览与长度分离。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test postgres_integration -- --nocapture`; `cargo test --locked --test value_envelope -- --nocapture`。
- **完成定义（DoD 验收断言）**：每种类型读取/排序/写回 round-trip 通过；schema hash 稳定且 generation 绑定。

#### T2-03：PostgreSQL `pg_cancel_backend` 取消

- **Task ID & 目标**：T2-03；实现 PID/权限/指纹核验和取消确认状态。
- **前置依赖（Depends On）**：T2-01。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/drivers/postgres.rs`、`src-tauri/src/drivers/cancel.rs`、`src-tauri/tests/postgres_cancel.rs`。
- **核心接口与实现要点**：实现 `CancelHandle`、`CancelResult`；先核对 backend PID、数据库、用户、指纹和权限，再调用 `pg_cancel_backend`；取消后回滚/清理会话。
- **必须守住的不变量（Do Not Break）**：不能取消其他用户会话；“信号已发出”与“服务端已确认终止”分开；权限不足明确返回 `CANCEL_SIGNAL_FAILED`。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test postgres_cancel -- --nocapture`; 无 URL 时运行 `cargo test --locked -- --nocapture`。
- **完成定义（DoD 验收断言）**：长查询取消 P95 在约定阈值内；错误 PID/无权限/指纹不符全部拒绝；连接可复用。

#### T2-04：PostgreSQL 只读会话与 Guard 方言

- **Task ID & 目标**：T2-04；把 SQL Guard 与 PG 只读角色/事务双保险接到 query_v1。
- **前置依赖（Depends On）**：T0-10、T2-01、T2-02。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/security/sql_guard.rs`、`src-tauri/src/drivers/postgres.rs`、`src-tauri/tests/sql_guard.rs`、`src-tauri/tests/postgres_integration.rs`。
- **核心接口与实现要点**：PG 连接设置 read-only transaction/只读角色；单条分析 `WITH ... UPDATE/DELETE`、`EXPLAIN ANALYZE`、`CALL`、`DO $$`、`PREPARE/EXECUTE`、`COPY`。
- **必须守住的不变量（Do Not Break）**：Rust Guard 是最终裁决；数据库权限失败不能被 UI 重试绕过；多语句按单条拒绝/独立判定。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test sql_guard -- --nocapture`; `cargo test --locked --test postgres_integration -- --nocapture`。
- **完成定义（DoD 验收断言）**：所有 P0 拒绝样例通过；只读会话无法写入；解析失败 fail-closed。

#### T2-05：PROD 临时解锁与 `WriteCapability`

- **Task ID & 目标**：T2-05；实现 `conn_unlock_prod`、二次认证、工单理由、TTL 和自动复锁。
- **前置依赖（Depends On）**：T0-11、T2-04。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/security/capability.rs`、`src-tauri/src/security/keyring.rs`、`src-tauri/src/commands/connection.rs`、`src-tauri/tests/security_capability.rs`。
- **核心接口与实现要点**：`UnlockProdRequest`、`WriteCapabilityResponse`；默认 TTL 15 分钟；校验 `connection_generation + write_capability + expiry + owner/window + scope`。
- **必须守住的不变量（Do Not Break）**：时间判定只用 `Instant`；断线、重连、窗口销毁和 generation 变化自动撤销；Keyring 不可用直接阻断。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test security_capability -- --nocapture`; `cargo test --locked -- --nocapture`。
- **完成定义（DoD 验收断言）**：错误工单/认证/过期/generation/窗口场景均拒绝；成功令牌不含明文 secret；写入口必须重新 verify。

#### T2-06：暂存网格事务与逐行乐观锁冲突

- **Task ID & 目标**：T2-06；实现 `grid_commit_tx` 的主键、版本列/原值条件和逐行 conflict 返回。
- **前置依赖（Depends On）**：T2-05、T2-02。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/commands/mutation.rs`、`src-tauri/src/drivers/postgres.rs`、`src-tauri/src/security/audit.rs`、`src-tauri/tests/grid_commit.rs`。
- **核心接口与实现要点**：使用 `GridCommitRequest.atomic`、`RowChange`、`CommitResult`、`RowConflict`；复合主键必须完整；影响行数不是 1 时返回 conflict。
- **必须守住的不变量（Do Not Break）**：无版本列时使用所有原值条件；`atomic=true` 默认全有或全无；不得静默覆盖并发更新。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test grid_commit -- --nocapture`; `cargo test --locked --test postgres_integration -- --nocapture`。
- **完成定义（DoD 验收断言）**：并发双方一个提交、另一个逐行冲突；before/after 审计在写入前生成；回滚路径不留下半事务。

#### T2-07：Rust 数据层 `MaskingPolicy`

- **Task ID & 目标**：T2-07；统一网格、SQL、导出、复制、FK Peek、AI context 的脱敏出口。
- **前置依赖（Depends On）**：T2-05、T2-02。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/security/masking.rs`、`src-tauri/src/security/mod.rs`、`src-tauri/tests/masking.rs`、`src/grid/masking.ts`（仅展示适配）。
- **核心接口与实现要点**：实现 `PiiClass`、`MaskAction`、`MaskingContext`、`MaskingPolicy::classify/apply/assert_export_safe`；单行 reveal token 有 TTL、scope 和审计。
- **必须守住的不变量（Do Not Break）**：视图层二次脱敏不能替代 Rust；复制/导出/FK/AI 不得绕过同一策略；reveal 不自动授予编辑/导出权限。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test masking -- --nocapture`; `pnpm.cmd exec tsc --noEmit`。
- **完成定义（DoD 验收断言）**：六类出口逐项覆盖；明文 reveal 过期即失效；PII 不出现在错误/日志/历史。

#### T2-08：审计、SSH/SSL 与凭证引用

- **Task ID & 目标**：T2-08；实现加密审计落库、tracing redaction 和 PostgreSQL SSH/SSL 配置引用。
- **前置依赖（Depends On）**：T1-01、T0-11、T2-05。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/security/{audit.rs,keyring.rs}`、`src-tauri/src/storage/audit_store.rs`、`src-tauri/src/drivers/postgres.rs`、`src-tauri/tests/audit_redaction.rs`。
- **核心接口与实现要点**：`AuditRecordInput`、`AuditSink`；meta 只存 `credential_ref`、证书引用和 known-hosts 引用；密码/SQL literal/PII error 入 logger 前清理。
- **必须守住的不变量（Do Not Break）**：不宣称远端事务与本地审计绝对原子；审计失败必须返回 `AUDIT_WRITE_FAILED` 或明确 outbox 状态。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test audit_redaction -- --nocapture`; `cargo test --locked -- --nocapture`。
- **完成定义（DoD 验收断言）**：日志扫描无 secret；审计 before/after 加密或按策略禁用；Keyring 不可用阻断连接保存。

#### T2-09：PostgreSQL 前端连接/结果/安全状态

- **Task ID & 目标**：T2-09；将 PG query_v1、只读状态、解锁、MaskingPolicy 接入 UI。
- **前置依赖（Depends On）**：T2-03、T2-05、T2-07。
- **允许改动的文件范围（Scope / Files）**：`src/connection/`、`src/store/connection.ts`、`src/store/security.ts`、`src/sql/`、`src/grid/`、`src/ipc/query_v1.ts`。
- **核心接口与实现要点**：状态展示来自 Rust response；标题栏仍由 `activeTabConnection` selector 推导；写按钮只表达 capability 状态，不做授权。
- **必须守住的不变量（Do Not Break）**：旧 task UI 不被删除；脱敏结果不能在前端恢复；过期/断线立即显示复锁。
- **自动化验证命令（Verification Commands）**：`pnpm.cmd exec tsc --noEmit`; `pnpm.cmd build`; PG integration tests。
- **完成定义（DoD 验收断言）**：PG 查询、取消、只读、解锁、脱敏和 stale generation 场景均可复现；无横向溢出。

#### T2-10：M2 闸门

- **Task ID & 目标**：T2-10；确认 PostgreSQL 首款服务端库和生产安全护栏达到退出标准。
- **前置依赖（Depends On）**：T2-06、T2-07、T2-08、T2-09。
- **允许改动的文件范围（Scope / Files）**：`.github/workflows/ci.yml`、`docs/architecture/`、`docs/api/`、`docs/plan/ai-development-plan.md`。
- **核心接口与实现要点**：执行 SQL Guard、只读、cancel、乐观锁、PII、审计、SSH/SSL、10 万行背压 benchmark。
- **必须守住的不变量（Do Not Break）**：无 PG URL 时核心测试仍全绿；有 PG URL 时不得 silently skip；旧 task 测试零破坏。
- **自动化验证命令（Verification Commands）**：`cargo fmt --all -- --check`; `cargo test --locked -- --nocapture`; `pnpm.cmd exec tsc --noEmit`; `pnpm.cmd build`。
- **完成定义（DoD 验收断言）**：M2 退出矩阵逐条有证据；性能、权限和安全负例无未解释失败；Progress Board 更新。

### M3：Phase 3 MySQL + 导入导出 + 结构设计器 / v1.0

#### T3-01：MySQL `EngineDriver` 与连接池

- **Task ID & 目标**：T3-01；实现 `EngineDriver::Mysql`、MySQL query/control pool 和基础 schema/value 映射。
- **前置依赖（Depends On）**：T2-10、T0-03。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/drivers/mysql.rs`、`src-tauri/src/drivers/mod.rs`、`src-tauri/tests/mysql_integration.rs`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`。
- **核心接口与实现要点**：优先使用 SQLx MySQL feature；若当前 ADR 只冻结 PG feature，必须新增 ADR 再扩展依赖；query/control pool 分离。
- **必须守住的不变量（Do Not Break）**：不得把 MySQL 行类型泄露到 IPC；DECIMAL 继续走 `BigDecimal`；无 URL 时只显式跳过真实库测试。
- **自动化验证命令（Verification Commands）**：`cargo check --locked`; `cargo test --locked --test mysql_integration -- --nocapture`。
- **完成定义（DoD 验收断言）**：MySQL driver 可连接/断开/ping/schema；类型 round-trip 测试有 URL 时通过。

#### T3-02：MySQL `KILL QUERY`、只读与会话重置

- **Task ID & 目标**：T3-02；实现 processlist id/指纹核验、`KILL QUERY`、回滚和连接 reset。
- **前置依赖（Depends On）**：T3-01、T2-04。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/drivers/mysql.rs`、`src-tauri/src/drivers/cancel.rs`、`src-tauri/tests/mysql_cancel.rs`。
- **核心接口与实现要点**：取消前核对 processlist id、用户、数据库和指纹；控制连接只执行固定语句；终止后回滚未提交事务并清理 session。
- **必须守住的不变量（Do Not Break）**：不能把信号发送当作 confirmed termination；错误 id/权限/指纹不符拒绝；连接不可带脏事务归还池。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test mysql_cancel -- --nocapture`; `cargo test --locked -- --nocapture`。
- **完成定义（DoD 验收断言）**：长查询取消、权限错误、连接复用和单一终态均有测试证据。

#### T3-03：RFC-4180 流式 CSV 导入

- **Task ID & 目标**：T3-03；实现四态 `Missing/SqlNull/EmptyString/Value` 和 `INSERT/UPSERT/IGNORE`。
- **前置依赖（Depends On）**：T2-10、T3-01。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/commands/transfer.rs`、`src-tauri/src/drivers/{postgres.rs,mysql.rs}`、`src-tauri/src/api/transfer.rs`、`src-tauri/tests/import_csv.rs`。
- **核心接口与实现要点**：使用 RFC-4180 reader，支持 CRLF/LF/BOM/引号内逗号/双引号/引号内换行；`ImportRequest`、`ImportCell`、`ConflictMode`；UPSERT 只更新显式列。
- **必须守住的不变量（Do Not Break）**：文本 `NULL` 是否 SQL NULL 由选项决定；每批事务错误返回行号/字段/数据库错误码/可重试性；写入口重新 verify capability。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test import_csv -- --nocapture`; `cargo test --locked -- --nocapture`。
- **完成定义（DoD 验收断言）**：带逗号、引号、缺列和空字段 fixture 全部通过；INSERT/UPSERT/IGNORE 行为与断言一致；取消不留半事务。

#### T3-04：流式导出与原子临时文件

- **Task ID & 目标**：T3-04；实现 CSV/JSON/SQL 导出、MaskingPolicy 管线和原子替换。
- **前置依赖（Depends On）**：T2-07、T2-10。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/commands/transfer.rs`、`src-tauri/src/storage/paths.rs`、`src-tauri/tests/export_atomic.rs`、`src/transfer/`。
- **核心接口与实现要点**：`ExportRequest`、`ScopedFileHandle`、进度 Channel；同目录随机临时文件，flush/fsync（平台可用范围内）后原子 rename；取消/失败/窗口销毁删除半成品。
- **必须守住的不变量（Do Not Break）**：目标文件不被部分覆盖；导出必须先经过 `MaskingPolicy`；路径只能来自 Dialog/Scoped FS。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test export_atomic -- --nocapture`; `pnpm.cmd exec tsc --noEmit`。
- **完成定义（DoD 验收断言）**：CSV/JSON/SQL 三格式成功、取消、磁盘失败和窗口销毁测试通过；目标文件原子性可验证。

#### T3-05：按引擎 DDL Migration Planner

- **Task ID & 目标**：T3-05；实现 Schema Draft、方言转义、dry-run 和危险操作警告。
- **前置依赖（Depends On）**：T2-10、T2-02、T3-01。
- **允许改动的文件范围（Scope / Files）**：`src-tauri/src/schema/{mod.rs,planner.rs,postgres.rs,mysql.rs,sqlite.rs}`、`src-tauri/src/api/schema.rs`、`src-tauri/tests/ddl_planner.rs`。
- **核心接口与实现要点**：`MigrationPlanRequest`、`MigrationPlan`、`PlannedStatement`、`MigrationWarning`；同引擎可执行，跨引擎 `executable=false`；标识符必须按方言转义。
- **必须守住的不变量（Do Not Break）**：不跨引擎硬拼 `MODIFY COLUMN` 或 SQLite `BIGINT AUTOINCREMENT`；DROP 默认注释并要求二次确认；重复列/非法默认值 fail-closed。
- **自动化验证命令（Verification Commands）**：`cargo test --locked --test ddl_planner -- --nocapture`; `cargo check --locked`。
- **完成定义（DoD 验收断言）**：三引擎危险/合法案例、dry-run、跨引擎报告测试通过；生成 SQL 不直接绕过 SQL Guard。

#### T3-06：导入导出前端向导

- **Task ID & 目标**：T3-06；实现 CSV/JSON/SQL 导入导出 UI、冲突策略和进度/取消。
- **前置依赖（Depends On）**：T3-03、T3-04。
- **允许改动的文件范围（Scope / Files）**：`src/transfer/`、`src/ipc/query_v1.ts`、`src/store/taskRegistry.ts`、`src/components/`（仅新增导入导出组件）。
- **核心接口与实现要点**：显示四态预览、`INSERT/UPSERT/IGNORE`、MaskingPolicy 状态、进度和错误行；使用 scoped handle，不接收任意路径字符串。
- **必须守住的不变量（Do Not Break）**：UI 不推断导入成功；取消必须调用 Rust task cancel；敏感数据预览仍脱敏。
- **自动化验证命令（Verification Commands）**：`pnpm.cmd exec tsc --noEmit`; `pnpm.cmd build`; Rust transfer tests。
- **完成定义（DoD 验收断言）**：带逗号引号 CSV、冲突策略、取消、失败重试和窄屏布局可复现。

#### T3-07：表结构设计器 UI

- **Task ID & 目标**：T3-07；接入 DDL planner、dry-run、危险提示和执行前二次确认。
- **前置依赖（Depends On）**：T3-05、T2-05。
- **允许改动的文件范围（Scope / Files）**：`src/schema/`、`src/ipc/query_v1.ts`、`src/store/security.ts`。
- **核心接口与实现要点**：展示 `MigrationPlan.statements/warnings/executable`；执行前重新校验 generation、WriteCapability 和 SQL Guard。
- **必须守住的不变量（Do Not Break）**：跨引擎只给差异报告；DROP/锁表影响必须显式确认；不能把 planner 输出直接当授权。
- **自动化验证命令（Verification Commands）**：`pnpm.cmd exec tsc --noEmit`; `cargo test --locked --test ddl_planner -- --nocapture`。
- **完成定义（DoD 验收断言）**：合法 DDL dry-run、危险 DDL 阻断、跨引擎不可执行状态和 capability 过期均正确显示。

#### T3-08：双端 CI、打包与发布材料

- **Task ID & 目标**：T3-08；建立 macOS/Windows 编译、测试和发布前检查。
- **前置依赖（Depends On）**：T3-02、T3-06、T3-07。
- **允许改动的文件范围（Scope / Files）**：`.github/workflows/`、`src-tauri/tauri.conf.json`、`.gitignore`、`docs/` 发布说明。
- **核心接口与实现要点**：CI 运行 fmt/check/test/tsc/build；验证 Tauri capabilities、CSP、Cargo.lock 和构建产物；Windows 使用 `pnpm.cmd`。
- **必须守住的不变量（Do Not Break）**：不提交 `target/`、`dist/`、`.env`、数据库、密钥或生成的临时文件；构建失败不可被忽略。
- **自动化验证命令（Verification Commands）**：`cargo fmt --all -- --check`; `cargo test --locked -- --nocapture`; `pnpm.cmd exec tsc --noEmit`; `pnpm.cmd build`。
- **完成定义（DoD 验收断言）**：macOS/Windows CI 关键 job 通过；权限/CSP 快照通过；发布产物不含 secret 或本地数据库。

#### T3-09：v1.0 发布闸门

- **Task ID & 目标**：T3-09；完成 Phase 3 退出审查，冻结 v1.0 发布候选。
- **前置依赖（Depends On）**：T3-08。
- **允许改动的文件范围（Scope / Files）**：`docs/plan/ai-development-plan.md`、`docs/architecture/`、`docs/api/`、`.github/`。
- **核心接口与实现要点**：汇总 MySQL/PG/SQLite、流式导入导出、DDL planner、MaskingPolicy、审计、双端 CI 和协议兼容矩阵。
- **必须守住的不变量（Do Not Break）**：Spike 1 `task_*` 零破坏；所有新 IPC 命令均有 Rust/TS 类型、permission/capability、错误码、日志 redaction 和越权负例。
- **自动化验证命令（Verification Commands）**：完整 CI 等价命令；有 URL 时额外运行 PG/MySQL integration；`cargo test --locked -- --nocapture`。
- **完成定义（DoD 验收断言）**：发布门槛逐条二元通过；未通过项明确为 NO-GO；Progress Board 中 T3-01～T3-09 只有在证据齐全后才能标 DONE。

### M4：Phase 4 扩展模块概要

M4 不与 v1.0 主线混做，后续应为每个模块单独创建 `T4-*` 任务和 ADR：

- **Redis 工作台**：`redis` driver、multiplexed 与 Pub/Sub/阻塞命令连接分离；生产/预发禁止 `KEYS *`，只允许游标 `SCAN`；CLI 命令白名单和写 capability。
- **BYOK/Ollama AI**：Rust 侧 prompt allowlist、Schema-Only 默认策略、`credential_ref` Keyring 引用；生成 SQL 必须重新过 SQL Guard/WriteCapability。
- **交互式 ER 图**：以 `SchemaSnapshot.schema_hash` 为布局版本键；布局只存 `er_layouts`，schema hash 变化不得静默复用旧布局。
- **同引擎 Schema Diff**：同引擎生成 `MigrationPlan`，跨引擎只返回差异报告；危险 DROP 默认注释与二次确认。

## 4. AI 执行状态追踪表（Progress Board）

状态只允许：`TODO`、`IN_PROGRESS`、`BLOCKED`、`DONE`。`Verified Commit` 必须填写提交哈希或 `WORKTREE-<日期>-<命令>` 形式的可复核证据。

| Task ID | Milestone | Status | Owner/Agent | Verified Commit |
| --- | --- | --- | --- | --- |
| S1 | Spike 1 | DONE | repository baseline | existing `cargo test --locked -- --nocapture` |
| T0-01 | M0 | DONE | Antigravity | `WORKTREE-2026-12-25-cargo-fmt-clippy-test-locked` |
| T0-02 | M0 | DONE | Antigravity | `WORKTREE-2026-12-25-protocol_v1-tsc-vite` |
| T0-03 | M0 | DONE | Antigravity | `WORKTREE-2026-12-25-value_envelope-clippy-D-warnings` |
| T0-04 | M0 | DONE | Antigravity | `WORKTREE-2026-12-25-sqlite-precision_unknown-4of4` |
| T0-05 | M0 | DONE | Antigravity | `WORKTREE-2026-12-25-rivet-driver-pg-skeleton` |
| T0-06 | M0 | DONE | Antigravity | `WORKTREE-2026-12-25-pg-fixture-skip-safe-2of2` |
| T0-07 | M0 | DONE | Antigravity | `WORKTREE-2026-12-25-query-v1-ipc-mirror-tsc-vite` |
| T0-08 | M0 | DONE | Antigravity | `WORKTREE-2026-12-25-query-v1-cmds-perms-bins-clippy` |
| T0-09 | M0 | DONE | Antigravity | `WORKTREE-2026-12-25-query-v1-sqlite-19of19-tests` |
| T0-10 | M0 | DONE | Antigravity | `WORKTREE-2026-12-25-sql-guard-fail-closed-6of6` |
| T0-11 | M0 | DONE | Antigravity | `WORKTREE-2026-12-25-keyring363-capability-3of3` |
| T0-12 | M0 | DONE | Antigravity | `WORKTREE-2026-12-25-m0-gate-28of28-clippy-tsc-vite` |
| T1-01 | M1 | DONE | Antigravity | `WORKTREE-2026-12-25-meta-store-migrations-2of2` |
| T1-02 | M1 | DONE | Antigravity | `WORKTREE-2026-12-25-uri-parser-conn-registry-3of3` |
| T1-03 | M1 | DONE | Antigravity | `WORKTREE-2026-12-25-sqlite-driver-query-v1-34of34` |
| T1-04 | M1 | DONE | Antigravity | `WORKTREE-2026-12-25-zustand-workspace-vitest-3of3` |
| T1-05 | M1 | DONE | Antigravity | `WORKTREE-2026-12-25-tanstack-table9-virtual-grid-2of2` |
| T1-06 | M1 | DONE | Antigravity | `WORKTREE-2026-12-25-sql-console-shortcuts-8of8-vite` |
| T1-07 | M1 | DONE | Antigravity | `WORKTREE-2026-12-25-sqlite-100k-bench-theme-9of9-vitest` |
| T1-08 | M1 | DONE | Antigravity | `WORKTREE-2026-12-25-m1-gate-ci-34rust-9vitest-vite` |
| T2-01 | M2 | DONE | Antigravity | `WORKTREE-2026-12-25-pg-pools-lease-backend-id` |
| T2-02 | M2 | DONE | Antigravity | `WORKTREE-2026-12-25-pg-envelope-schema-hash-3of3` |
| T2-03 | M2 | DONE | Antigravity | `WORKTREE-2026-12-25-pg-cancel-backend-37of37` |
| T2-04 | M2 | DONE | Antigravity | `WORKTREE-2026-12-25-pg-readonly-sql-guard-dialect` |
| T2-05 | M2 | DONE | Antigravity | `WORKTREE-2026-12-25-conn-unlock-prod-keyring-cap` |
| T2-06 | M2 | DONE | Antigravity | `WORKTREE-2026-12-25-grid-commit-optimistic-40of40` |
| T2-07 | M2 | DONE | Antigravity | `WORKTREE-2026-12-25-masking-policy-6-egresses-2of2` |
| T2-08 | M2 | DONE | Antigravity | `WORKTREE-2026-12-25-audit-store-pg-ssh-ssl-refs-2of2` |
| T2-09 | M2 | DONE | Antigravity | `WORKTREE-2026-12-25-pg-frontend-unlock-masking-11of11` |
| T2-10 | M2 | DONE | Antigravity | `WORKTREE-2026-12-25-m2-gate-44rust-11vitest-clippy-vite` |
| T3-01 | M3 | DONE | Antigravity | `WORKTREE-2026-12-25-adr0003-mysql-driver-2of2` |
| T3-02 | M3 | DONE | Antigravity | `WORKTREE-2026-12-25-mysql-kill-query-reset-2of2` |
| T3-03 | M3 | DONE | Antigravity | `WORKTREE-2026-12-25-rfc4180-csv-4state-50of50` |
| T3-04 | M3 | DONE | Antigravity | `WORKTREE-2026-12-25-atomic-export-scoped-mask-2of2` |
| T3-05 | M3 | DONE | Antigravity | `WORKTREE-2026-12-25-ddl-planner-3engines-2of2` |
| T3-06 | M3 | DONE | Antigravity | `40e658d` / `8df0fd0` (Batch C-F TransferWizard & scoped handle runtime wiring) |
| T3-07 | M3 | DONE | Antigravity | `40e658d` / `04106aa` (Batch C-E SchemaDesigner & DDL plan-bound execution) |
| T3-08 | M3 | IN_PROGRESS | Antigravity | `5dc71e4` (Windows desktop UI polish done; macOS & signed installers UNVERIFIED ENV) |
| T3-09 | M3 | BLOCKED | Antigravity | `PENDING-Round5-SQLite-Windows-GO; live PG/MySQL & macOS UNVERIFIED (ENV)` |
| T4-* | M4 | DONE | Antigravity | `8ed1fe8` / `4cec703` / `af2d495` / `T4-04` (ER/Saved Queries, Schema Diff, Schema-Only AI, Redis Workbench) |
| T4-01 | M4 | DONE | Antigravity | `8ed1fe8` (ER diagram, saved queries, grid WHERE filter; 74 Rust / 17 Vitest) |
| T4-02 | M4 | DONE | Antigravity | `4cec703` (Same-engine Schema Diff & cross-engine ReportOnly; 75 Rust / 17 Vitest) |
| T4-03 | M4 | DONE | Antigravity | `af2d495` (Schema-Only AI SQL assistant, Keyring, SSRF guard & SQL Guard; 76 Rust / 17 Vitest) |
| T4-04 | M4 | DONE | Antigravity | `WORKTREE-2026-12-25-redis-workbench-36cmds-77rust-17vitest-vite` |

执行某个任务后，只修改对应行的 `Status`、`Owner/Agent`、`Verified Commit`，不得重排任务编号或删除依赖。

## 5. 标准单任务派发提示词模板（Agent Handoff Template）

```markdown
你是 rivet-db 的执行型工程 Agent。请严格按
`docs/plan/ai-development-plan.md` 执行任务 `<TASK_ID>`。

执行顺序：
1. 读取任务卡片、所有 Depends On 任务结果和以下基线：
   `docs/prd/rivet-prd-v1.3.md`
   `docs/architecture/system-architecture.md`
   `docs/architecture/detailed-design.md`
   `docs/adr/0001-stream.md`
   `docs/adr/0002-spike2-decisions.md`
   相关 `src-tauri/src/`、`src-tauri/tests/`、`src/` 文件。
2. 只修改任务卡片 Scope / Files；发现需要越界时先停止并报告，不要擅自扩大范围。
3. 先检查 Do Not Break，再实现核心接口；不得修改冻结的 `task_*` 契约或常量：
   `MAX_IN_FLIGHT = 4`
   `MAX_ROWS_PER_CHUNK = 500`
   `MAX_CHUNK_BYTES = 256 * 1024`
   `DEFAULT_ACK_TIMEOUT_MS = 15_000`
4. 运行 Verification Commands。真实 PG/MySQL URL 缺失时，只允许按计划显式 skipped；
   单元、SQLite、协议和安全负例必须通过。
5. 逐条核对 DoD。任何一条失败都将任务标为 BLOCKED，并给出复现命令和下一步。
6. 只有全部 DoD 通过，才更新本文件 Progress Board 中 `<TASK_ID>`：
   `Status=DONE`、`Owner/Agent=<你的标识>`、`Verified Commit=<提交哈希或可复核工作树证据>`。

最终输出必须包含：
- 修改文件清单；
- 关键接口/不变量变化；
- 执行过的命令及结果；
- DoD 逐条 PASS/FAIL；
- 是否需要后续任务或 ADR。
```

## 6. 推荐首批启动任务

最先启动：

1. **T0-01**：锁定 SQLx/Tokio/rustls 依赖和三项 ADR，避免后续 Agent 在版本、协议和旧契约上分叉。
2. **T0-02**：先建立 `ValueEnvelopeV2` 与 `query_v1_*` 类型，给 Rust/TS 并行任务提供稳定边界。
3. **T0-03**：优先完成 `BigDecimal` comparator 和负例测试，后续 SQLite/PG driver 才不会把精度错误扩散到网格和写回。


