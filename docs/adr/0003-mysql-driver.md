# ADR-0003：MySQL 驱动依赖扩展与 `KILL QUERY` 取消语义

- **状态**：已采纳
- **日期**：2026-12-25
- **适用阶段**：Phase 3（M3：`T3-01`～`T3-09`）
- **承接**：[ADR-0002](0002-spike2-decisions.md)

## 1. 决策摘要

1. 在 `src-tauri/Cargo.toml` 中为 `sqlx 0.8` 启用 `"mysql"` feature（复用既有 `runtime-tokio-rustls`、`bigdecimal`、`chrono`、`uuid`、`json`），并立即锁定 `src-tauri/Cargo.lock`。
2. `sqlx::MySqlPool` 与 `MySqlRow` 严格私有封装在 `src-tauri/src/drivers/mysql.rs`，上层仅通过 `EngineDriver::Mysql(MysqlDriver)` 与 object-safe `RivetDriver` / `ValueEnvelopeV2` 交互。
3. MySQL `UNSIGNED BIGINT` 必须映射为 `ValueEnvelopeV2::UInt64`，`DECIMAL`/`NEWDECIMAL` 走 `BigDecimal`，严禁经过 `f64`。
4. MySQL 连接拆分为 `query_pool` 与 `control_pool`；取消查询前必须在 `control_pool` 核验 `processlist_id`、当前用户、数据库与 `@@server_uuid` 实例指纹，再执行固定 `KILL QUERY <id>`，取消后显式区分 `Signaled` 与 `ConfirmedTerminated`，并在归还连接前执行 `ROLLBACK` 与会话重置。
5. CI 无真实 MySQL 时，`RIVET_TEST_MYSQL_URL` 未设置仅显式 `[SKIPPED]` 在线库测试，离线单元、协议与安全负例测试必须全绿。
