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

## 6. 协议与模块接线状态矩阵（2026-12-25 审计校准）

| 协议 / 模块 | 状态 | 权限 / 安全边界 | 回归测试 |
| --- | --- | --- | --- |
| `task_start` / `task_ack` / `task_cancel` / `spike_dataset_info` | **FROZEN (Spike 1, Runtime Wired)** | `main` 窗口 ACL + Credit/ACK + `InterruptHandle` | `acl`、`cancel`、`stream`（8/8 PASS） |
| `query_v1_start` / `query_v1_ack` / `query_v1_cancel` | **PARTIAL (SQLite Runtime Wired; PG/MySQL 整改中)** | `protocolVersion=1`、`conn_id` + `generation`、`ValueEnvelopeV2` | `protocol_v1`、`query_v1` |
| `connection_parse_uri` / `conn_unlock_prod` | **LIB-ONLY (待批次 C 接入 Tauri Runtime)** | 逐段 decode 不回显密码、Keyring 健康检查、单调时钟 `WriteCapability` | `connection`、`security_capability` |
| `grid_commit_tx` / `DefaultMaskingPolicy` / `SqliteAuditStore` | **REMEDIATING (批次 B/C)** | 复合主键 + 乐观锁 + AEAD 密文审计 + 全出口统一脱敏 | `grid_commit`、`masking`、`audit_redaction` |
| RFC-4180 CSV 导入 / 原子流式导出 / 三引擎 DDL Planner | **REMEDIATING (批次 B/C)** | 真流式读取 + 批尾取消回滚 + Win32 原子替换 + DDL 默认值差异 | `import_csv`、`export_atomic`、`ddl_planner` |
| PostgreSQL / MySQL 驱动与服务端取消 | **REMEDIATING (批次 B/C；缺在线库实测)** | 物理连接会话绑定取消 + 脏连接丢弃 + 无 `f64` | `postgres_*`、`mysql_*`（无 URL 时显式 `[SKIPPED]`） |
