# Rivet `query_v1_*` 版本化流式查询 IPC 契约

> **协议版本**：`protocolVersion = 1`  
> **兼容性**：完全独立于已冻结的 Spike 1 `task_*` 命令（`task_start / task_ack / task_cancel` 保持零破坏）。

## 1. 常量与硬约束（与 Spike 1 共用同一背压引擎）

- `MAX_IN_FLIGHT = 4`
- `MAX_ROWS_PER_CHUNK = 500`
- `MAX_CHUNK_BYTES = 262_144`（256 KiB）
- `DEFAULT_ACK_TIMEOUT_MS = 15_000`
- 所有请求必须携带 `protocolVersion: 1`，传入非 `1` 版本号一律返回 `INVALID_REQUEST`。
- 所有调用自动从 Tauri `WebviewWindow` 提取真实 `(windowLabel, webviewLabel, origin)`，与 `(ownerId, generation)` 联合校验。

## 2. IPC Commands

### `query_v1_start`
- **Permission**：`allow-query-v1-start`（仅授权 `main` 窗口）
- **入参**：`request: QueryRequest`、`onEvent: Channel<QueryStreamEventV1>`
- **返回**：`QueryV1StartResponse { protocolVersion: 1, taskId, connId, generation, maxInFlight: 4, maxRowsPerChunk, maxChunkBytes: 262144 }`
- **错误码**：`INVALID_REQUEST`、`FORBIDDEN`、`STALE_GENERATION`、`INTERNAL`

### `query_v1_ack`
- **Permission**：`allow-query-v1-ack`（仅授权 `main` 窗口）
- **入参**：`request: QueryV1AckRequest { protocolVersion: 1, taskId, connId, generation, ownerId, ackSeq }`
- **返回**：`QueryV1AckResponse { protocolVersion: 1, taskId, acceptedSeq, inFlight }`
- **错误码**：`INVALID_REQUEST`、`FORBIDDEN`、`STALE_GENERATION`、`TASK_NOT_FOUND`、`INVALID_ACK`

### `query_v1_cancel`
- **Permission**：`allow-query-v1-cancel`（仅授权 `main` 窗口）
- **入参**：`request: QueryV1CancelRequest { protocolVersion: 1, taskId, connId, generation, ownerId, reason? }`
- **返回**：`QueryV1CancelAck { protocolVersion: 1, taskId, state: "Signaled" | "AlreadyTerminal" }`
- **错误码**：`INVALID_REQUEST`、`FORBIDDEN`、`STALE_GENERATION`、`TASK_NOT_FOUND`

## 3. 流式事件（`QueryStreamEventV1`）

```json
{
  "event": "chunk",
  "protocolVersion": 1,
  "taskId": "...",
  "connId": "sqlite-default",
  "connGeneration": 1,
  "seq": 0,
  "columns": ["id", "snowflake_id", "amount_val", "payload"],
  "rows": [[
    { "kind": "int64", "text": "1", "signed": true },
    { "kind": "int64", "text": "1871549203847000001", "signed": true },
    { "kind": "int64", "text": "1", "signed": true },
    { "kind": "text", "text": "row-000001" }
  ]],
  "byteSize": 61234
}
```

```json
{
  "event": "terminal",
  "protocolVersion": 1,
  "taskId": "...",
  "connId": "sqlite-default",
  "connGeneration": 1,
  "status": "Completed",
  "totalRows": 100000,
  "totalChunks": 200,
  "reason": null
}
```

## 4. M0 验收与回归基线（2026-12-25）

- 已通过 Rust/TS 线格式快照测试（`protocol_v1`）、Tauri command/permission/capability 二进制校验（`cargo check --locked --bins`）与 SQLite 100,000 行流式背压集成测试（`src-tauri/tests/query_v1.rs`）。
- 10 秒 ACK 暂停期间 `rows_read` 保持静止且 `in_flight == 4`；重复 ACK、超前 ACK、跨 owner、跨 `connId`、过期 `generation`（`STALE_GENERATION`）与非法 `protocolVersion`（`INVALID_REQUEST`）均已通过负例回归。
- SQLite 存储类 `REAL` 强制输出 `ValueEnvelopeV2::Float64 { precisionUnknown: true }`，禁止无提示精确回写。

## 5. M2 PostgreSQL 与生产安全护栏扩展（2026-12-25）

- 新增前端 IPC 镜像：`unlockProdConnection`（`conn_unlock_prod`）与 `parseConnectionUri`（`connection_parse_uri`）。
- PostgreSQL 侧采用双层只读防线（`DefaultSqlGuard` + `SET TRANSACTION READ ONLY`）、独立 `control_pool` + `pg_cancel_backend` PID/用户/指纹/权限核验、`DefaultMaskingPolicy` 六类出口统一脱敏，以及 `SqliteAuditStore` 密文审计落库。

## 6. 协议与模块接线状态矩阵（2026-12-25 批次 C 接线后）

| 协议 / 模块 | 状态 | 权限 / 安全边界 | 回归测试 |
| --- | --- | --- | --- |
| `task_start` / `task_ack` / `task_cancel` / `spike_dataset_info` | **FROZEN (Spike 1, Runtime Wired)** | `main` 窗口 ACL + Credit/ACK + `InterruptHandle` | `acl`、`cancel`、`stream`（8/8 PASS） |
| `query_v1_start` / `query_v1_ack` / `query_v1_cancel` | **RUNTIME WIRED (SQLite/PG/MySQL)** | `protocolVersion=1`、`conn_id` + `generation`、`DefaultSqlGuard`、`DefaultMaskingPolicy`、`page.limit` | `protocol_v1`、`query_v1` |
| `connection_*` / `schema_snapshot` / `conn_unlock_prod` | **RUNTIME WIRED (main capability)** | OS Keyring、`ConnectionRegistry` 单一 `generation`、三路联级撤销（任务/写能力/PII 揭示） | `connection`、`security_capability`、`runtime_wiring` |
| `grid_commit_tx` / `DefaultMaskingPolicy` / `SqliteAuditStore` | **RUNTIME WIRED (SQLite tx + AEAD)** | 复合主键 + 乐观锁 + ChaCha20-Poly1305 AEAD 密文审计 + 全出口统一脱敏 | `grid_commit`、`masking`、`audit_redaction` |
| `transfer_register_scoped_file` / `import_start` / `export_start` / `ddl_plan` / `ddl_execute` | **RUNTIME WIRED (main capability)** | Opaque 句柄表、真流式 RFC-4180 + 批尾取消回滚、Win32 `ReplaceFileW` 原子替换、三引擎 DDL Planner | `import_csv`、`export_atomic`、`ddl_planner`、`runtime_wiring` |
| PostgreSQL / MySQL 在线实测与 macOS 打包 | **PENDING LIVE ENV** | 物理会话绑定取消与脏连接关闭已落地；真实 PG/MySQL 实例与 macOS `.dmg/.app` 待对应环境实测 | `postgres_*`、`mysql_*`（无 URL 时显式 `[SKIPPED]`） |
