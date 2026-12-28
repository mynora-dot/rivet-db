# Rivet Spike 1 — Tauri 2 Capability & CSP 安全基线

## 1. 窗口与命令权限矩阵

| 窗口 Label | 允许 Origin | 允许 Commands | 拒绝项 |
| :--- | :--- | :--- | :--- |
| `main` | `tauri://localhost`, `http://tauri.localhost`, `https://tauri.localhost`, `http://localhost:1420` (仅 dev) | `task_*`, `spike_dataset_info`, `query_v1_*`, `sql_analyze`, `sql_execute_write`, `sql_tx_*`, `connection_parse_uri`, `connection_list`, `connection_pick_file`, `connection_test`, `connection_create`, `connection_update`, `connection_update_meta`, `connection_reorder`, `connection_duplicate`, `connection_reconnect`, `connection_delete`, `connection_ping`, `connection_close`, `connection_discover_catalog`, `schema_snapshot`, `schema_list_objects`, `schema_object_detail`, `conn_unlock_prod`, `conn_relock_prod`, `grid_commit_tx`, `grid_fk_peek`, `grid_read_blob`, `grid_table_count`, `transfer_*`, `import_start`, `export_start`, `ddl_plan`, `ddl_execute`, `schema_diff`, `saved_query_*`, `query_history_*`, `er_layout_*`, `ai_*`, `redis_*`, `backup_start`, `restore_preview`, `restore_execute`, `audit_list`, `audit_detail`, `audit_export`, `pii_rule_*`, `activity_snapshot`, `activity_cancel_session`, `data_diff_preview`, `data_sync_execute` | 任意无约束文件系统路径读写、任意远程 URL 代理、未注册命令 |
| 其他窗口（如 `popup` / 远程页面） | 无 | **全部拒绝** | 拒绝全部 IPC 命令 |

对应配置文件：
- `src-tauri/capabilities/main.json`
- `src-tauri/permissions/tasks.toml`
- `src-tauri/permissions/desktop.toml`
- `src-tauri/permissions/query_v1.toml`
- `src-tauri/permissions/workspace.toml`
- `src-tauri/permissions/ai.toml`
- `src-tauri/permissions/redis.toml`
- `src-tauri/permissions/ops.toml`

## 1.1 P0-A 连接向导 v2 新增命令安全边界

- `conn_unlock_prod`：不从 IPC 读取身份凭据。每次申请在 macOS 调用 LocalAuthentication、Windows 调用 UserConsentVerifier，未通过则拒绝。签发前重新检查连接代次。身份验证与工单审批是不同步骤，工单字段仍只作审计记录。

- `connection_pick_file`：调用系统原生文件对话框（Windows `comdlg32` / macOS `osascript` / Linux `zenity`），仅返回文件路径与存在性元数据，绝不向前端回传私钥或文件内容。
- `connection_test`：执行真实连接测试与结构化诊断，所有错误信息经 `redact_connection_error` + `redact_log_message` 脱敏，不修改 `rivet_meta.db` 或 `ConnectionRegistry`。
- `connection_create` / `connection_update` / `connection_duplicate`：数据库密码、TLS 客户端私钥、SSH 密码/私钥/口令、代理密码均只写入 OS Keyring；`rivet_meta.db`（Schema v2）只保存 `keyring://` 引用；`PROD` 环境强制 `readonly_default = true`。
- `connection_reconnect`：支持从 `Degraded` / `Closed` 状态恢复连接，成功时原子递增 `conn_generation` 并触发级联撤销旧任务、WriteCapability、PII reveal 与 DDL plan。
- `connection_update_meta` / `connection_reorder`：仅更新分组、收藏与排序等非安全组织元数据，不改动安全标志与 generation。
- `connection_discover_catalog`：通过活驱动租约查询真实数据库 / Schema 列表。

## 1.2 P0-C SQL 控制台 v2 新增命令安全边界

- `sql_analyze`：Rust 按数据库方言切分语句，返回 UTF-16 位置、行列诊断和执行方式。纯查询脚本逐条返回结果集；纯 `INSERT`、带 `WHERE` 的 `UPDATE` / `DELETE` 可组成写入脚本。读写混合、危险语句、DDL、事务控制或无法识别的语句不可批量写入。
- `sql_execute_write`：默认仅允许一条语句。控制台在 Auto-commit 下可显式指定 `mode: "script"`；后端重新分析整段 SQL 和每条语句，通过租约、写权限和审计检查后才在同一连接上逐条执行。参考 [DBeaver 的脚本提交和错误处理](https://dbeaver.com/docs/dbeaver/SQL-Execution/)，全部成功后提交，首个错误停止并请求回滚，报告语句序号、行号及回滚结果。整批记录一次加密审计。回滚要求表支持事务（例如 MySQL InnoDB）。已打开的手动事务仍逐条执行。
- `sql_tx_status` / `sql_tx_begin` / `sql_tx_commit` / `sql_tx_rollback` / `sql_tx_savepoint` / `sql_tx_exec`：按 `(conn_id, generation, owner_id)` 绑定真实独立数据库事务连接（SQLite 专属线程 / PG `PoolConnection` / MySQL `PoolConnection`）；只读或 PROD 连接开启事务及执行写入均强制校验 `WriteCapability`，事务内查询经 `MaskingPolicy` 脱敏，事务内写入经 AEAD 审计落盘；连接撤销/重连或窗口关闭时自动 `ROLLBACK` 释放会话。 事务内成功语句标记 `pending`，收到提交确认后标记 `committed`，确认回滚后标记 `compensated`。
- `export_start`（`sql` 字段扩展）：支持直接导出只读 SQL 查询结果，强制经 Rust `DefaultSqlGuard`（ReadOnly + 单语句）、`MaskingPolicy`、`ScopedFilePurpose::ExportDestination` 单次句柄与原子替换写入。
- `query_history_list` / `query_history_record`：Rust 侧始终调用 `redact_sql_literals` 重新脱敏字符串与数值字面量后再写入 `rivet_meta.db::query_history`。

## 1.3 P0-D DataGrid v2 新增命令安全边界

- `grid_fk_peek`：使用参数化查询按外键值查询目标表关联行，并在 Rust 侧强制通过 `DefaultMaskingPolicy`（`MaskAction::ForeignKeyPeek`）脱敏全部返回行，防止通过外键预览绕过 PII 脱敏。
- `grid_read_blob`：按主键精确按需读取单个 BLOB 单元格（默认上限 1 MiB、硬上限 4 MiB），先经 `MaskingPolicy::classify` 校验，属于 `Secret` / `Token` 分类的二进制列直接返回 `PII_REVEAL_DENIED`。
- `grid_table_count`：生成 `SELECT COUNT(*) FROM <table> [WHERE (...)]` 并强制经 `DefaultSqlGuard`（`ReadOnly`、单语句）校验后执行，阻断过滤条件中的 SQL 注入与多语句绕过。

## 1.4 P1 运维闭环新增命令安全边界

- `backup_start`：通过单次 `ExportDestination` 句柄 + `AtomicTempFile` 生成三引擎逻辑 SQL 备份；默认 `Masked` 模式经 `DefaultMaskingPolicy` 脱敏，`UnmaskedAuthorized` 模式强制校验含 `export_unmasked` 的 `WriteCapability`，全过程支持 `TransferTaskRegistry` 取消与 AEAD 审计。 SQLite 支持结构和数据，服务端仅支持数据快照。
- `restore_preview` / `restore_execute`：对受控 `ImportSource` 文件分别预检；超出容量、包含不支持的事务控制或 MySQL 结构变更时拒绝执行。生产写入要求授权和破坏性变更确认。回滚结果未确认时需人工核对。
- `audit_list` / `audit_detail` / `audit_export`：只读查询 `rivet_meta.db::audit_records`；详情查看与合规报告导出（CSV / JSON）由 Rust 使用 OS Keyring 主密钥执行 ChaCha20-Poly1305 AEAD 标签与 `key_ref` AAD 验签，经单次 `ExportDestination` 句柄 + `AtomicTempFile` 原子写盘，并将解密预览与元数据经 JSON 脱敏和 `redact_log_message` 二次脱敏后输出，绝不暴露主密钥或明文敏感信息。
- `pii_rule_list` / `pii_rule_save` / `pii_rule_delete`：管理 `rivet_meta.db::pii_rules` 中的自定义列级脱敏规则并实时同步到 `DefaultMaskingPolicy`；内置 `Secret` / `Token` 检测始终优先生效，无法被自定义规则降级绕过。
- `activity_snapshot` / `activity_cancel_session`：展示本窗口活跃查询流、传输/备份任务、未提交显式事务与数据库引擎遥测（SQLite PRAGMA / PG `pg_stat_activity` / MySQL `information_schema.processlist`，SQL 字面量全部脱敏）；取消远端服务端会话经 `control_pool` 执行，且对 PROD/只读连接强制校验 `WriteCapability` 并记录 AEAD 审计。
- `data_diff_preview` / `data_sync_execute`：跨表/跨连接无损 `ValueEnvelopeV2` 数据比对与单事务原子同步；比对预览样本强制经 `DefaultMaskingPolicy` 脱敏，PROD 源表明文同步强制校验 `export_unmasked` `WriteCapability`，PROD/只读目标表强制校验 `import + sql_write` `WriteCapability`，`FullMirror` 删除或 `truncateTargetFirst` 强制核验准确目标表名，全量写入 AEAD 审计。 执行必须带回预览的 `revision`；比对不完整、比对键重复或为空、映射值变化时不执行。

## 2. WebView 内容安全策略（CSP）

`src-tauri/tauri.conf.json` 强制启用严格 CSP：

```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; object-src 'none'; base-uri 'none'; frame-ancestors 'none'
```

- 拒绝未授权远程脚本与远程 `fetch/XHR`。
- 拒绝内联 `<script>` 执行与 `eval`。
- 拒绝被外部页面通过 `iframe` 嵌入。

## 3. 生命周期与越权防护

- **Task ACL 绑定**：每个任务创建时绑定 `(window_label, webview_label, origin, conn_generation, owner_id)`，任何一项不匹配即返回 `Forbidden`。
- **窗口销毁自动清理**：`lib.rs` 监听 `WindowEvent::Destroyed`，自动取消该窗口名下全部运行中任务并释放 SQLite 连接与 worker 线程，确保无迟到结果投递与资源泄漏。
