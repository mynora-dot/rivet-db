# Rivet v1.0 发布说明草案（DRAFT — 尚未发布 / 整改中）

> **当前状态**：`BLOCKED / NO-GO`。根据 2026-12-25 对抗审计，当前版本正在进行批次 A/B/C/D 整改，尚未达到 `v1.0.0-rc.1` 发布准出条件（包括：桌面运行时全量命令接线、Windows 原子替换、真实 AEAD 审计、PG/MySQL 物理会话绑定取消，以及真实 PG/MySQL 与 macOS 打包实测）。

- **草案日期**：2026-12-25
- **技术栈**：Tauri 2 + Rust（`sqlx 0.8.6` / `rusqlite 0.32` / `bigdecimal 0.4.11` / `keyring 3.6.3`）+ React 19 / TypeScript / Zustand 5 / TanStack Table v9 + TanStack Virtual 3
- **支持平台**：Windows x64（WebView2 + Credential Manager）与 macOS（WKWebView + Keychain）

## 1. v1.0 核心能力总览

1. **三引擎原生驱动（SQLite / PostgreSQL / MySQL）**
   - 统一通过 object-safe `RivetDriver` 与 `EngineDriver::{Sqlite, Mysql, Postgres}` 抽象，不向 IPC 或上层泄露 `sqlx::Database` / `rusqlite::Connection`。
   - SQLite 使用专属 OS Worker 线程 + `InterruptHandle`；PostgreSQL 与 MySQL 严格分离 `query_pool` 与 `control_pool`，支持 `pg_cancel_backend` / `KILL QUERY` 核验（PID/processlist ID、用户、数据库、服务端实例指纹与权限）并显式区分 `Signaled` 与 `ConfirmedTerminated`。
2. **高精度无损数值协议（`ValueEnvelopeV2` + `query_v1_*`）**
   - `BIGINT` / `UNSIGNED BIGINT` / 38 位 `DECIMAL` 全链路以十进制文本与 Rust `BigDecimal` 传输、比较与绑定，零 `f64` / JS `Number` / `parseFloat` 中转；SQLite `REAL` 自动标记 `precisionUnknown = true` 且禁止无提示精确回写。
   - 完整保留冻结的 Spike 1 `task_*` 契约与 `MAX_IN_FLIGHT = 4`、`MAX_ROWS_PER_CHUNK = 500`、`MAX_CHUNK_BYTES = 262,144`、`DEFAULT_ACK_TIMEOUT_MS = 15,000` 有界背压不变量。
3. **生产环境安全护栏**
   - **SQL Guard**：零正则方言词法分析，fail-closed 阻断多语句、注释/Unicode 空白绕过、MySQL `/*! ... */`、写 CTE、`EXPLAIN ANALYZE`、`CALL`、`DO $$`、`PREPARE`/`EXECUTE`、`COPY` 与 PG 副作用管理函数；配合数据库端 `SET TRANSACTION READ ONLY` / `START TRANSACTION READ ONLY`。
   - **PROD 临时解锁**：`conn_unlock_prod` 强制检查 OS Keyring 可用性（不可用返回 `CREDENTIAL_STORE_UNAVAILABLE`，绝不降级）、工单/理由/二次认证与单调时钟 `Instant`（≤ 15 分钟 TTL），到期/断线/重连自动复锁。
   - **暂存网格乐观锁事务**：`grid_commit_tx` 强制复合主键完整、版本列或全原值条件更新、`atomic = true` 冲突全量回滚与写前加密审计记录。
   - **统一脱敏管线**：`DefaultMaskingPolicy` 覆盖 Grid / SQL 结果 / 导出 / 剪贴板 / FK Peek / AI Context / Edit 全部出口，支持 JSON 嵌套 PII 识别；单行查看令牌严格限定 `MaskAction::Grid` + 短 TTL，绝不扩散。
   - **加密审计与凭证分离**：`rivet_meta.db` 采用 `BEGIN IMMEDIATE` + checksum 事务迁移，仅保存 `keyring://` 引用与加密审计密文；日志入库前经 `redact_log_message` 清理密码、Token、邮箱与 SQL 字面量。
4. **流式导入导出与 DDL Migration Planner**
   - 字节级 RFC-4180 流式 CSV 导入（BOM / CRLF / 引号逗号 / 转义双引号 / 引号内换行）与四态 `Missing / SqlNull / EmptyString / Value`，`UPSERT` 严格只更新显式列，中途取消整批回滚。
   - 流式原子导出（CSV / JSON / SQL），经 `ScopedExportPath` 防路径穿越、`MaskingPolicy` 脱敏、`AtomicTempFile` 同目录临时文件 `flush + sync_all` 后原子替换，取消/失败自动清理半成品。
   - 三引擎 DDL Migration Planner：同引擎方言转义与 dry-run 锁影响提示，`DROP` 默认注释并要求表名二次确认，跨引擎强制 `executable = false` 纯差异报告。

## 2. 发布前打包与签名清单（macOS / Windows）

- **CI 闸门**：见 [.github/workflows/ci.yml](../.github/workflows/ci.yml)（`windows-latest` + `macos-latest` 双矩阵，无真实数据库时在线 PG/MySQL 测试显式 `[SKIPPED]`，其余全绿）。
- **macOS 发布**：配置 Developer ID Application 证书与 `APPLE_ID` / `APPLE_TEAM_ID` / App-Specific Password 执行签名与 Notarization，构建 `.dmg` / `.app`。
- **Windows 发布**：配置 EV/OV 代码签名证书（Authenticode）构建 MSI / NSIS 安装包，验证 WebView2 运行时与 Windows Credential Manager 交互。
- **零敏感产物检查**：发布包与 Git 仓库严禁包含 `.env`、`*.db`/`*.sqlite*`、私钥/证书、临时构建目录（`target/`、`dist/`、`gen/schemas/`）。

## 3. 后续扩展（M4 路线图）

Redis 工作台（`SCAN` 替代 `KEYS *`、Pub/Sub 连接隔离）、BYOK/Ollama AI Schema-Only 助手、基于 `schema_hash` 版本化的交互式 ER 图与同引擎 Schema Diff 将按独立 ADR 与 `T4-*` 任务增量落地。
