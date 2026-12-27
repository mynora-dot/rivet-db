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

## 3. P0 日常闭环整改记录

### P0-A 连接向导 v2（已完成首轮实现，待真实 PG/MySQL/SSH 在线环境复测）

- **元数据库 Schema v2**：`connections` 新增 `default_schema`、`favorite`、`sort_order`、`proxy_config_json`；保留 v1 checksum 不变并支持平滑事务升级；所有 `*Ref` 强制校验 `keyring://` 前缀并拒绝明文敏感 JSON。
- **OS Keyring 扩展**：新增 `SshPassword`、`TlsClientKey`、`ProxyPassword` 命名空间，零明文降级；删除连接时同步清理全部关联 Keyring 条目。
- **连接组织**：支持分组（含历史分组建议）、收藏置顶、4 种排序（自定义 / 名称 / 环境 / 最近连接）、上移/下移持久化、快速复制配置（独立克隆 Keyring 条目）与复制并编辑。
- **TLS / SSH / Proxy 传输层**：
  - PostgreSQL / MySQL 支持 `Disable` / `Prefer` / `Require` / `VerifyCa` / `VerifyFull`、CA 根证书、客户端证书、客户端私钥（路径或安全导入 OS Keyring）；
  - 实现纯 Rust `tokio::net` `HTTP CONNECT`（含 Basic 认证）与 `SOCKS5`（RFC 1928/1929）本地转发隧道；
  - 实现基于系统 OpenSSH `ssh -N -L` 的 SSH Tunnel（支持 KeyFile / KeyringPem / UserPass / Agent、Keepalive、StrictHostKeyChecking 及 Proxy→SSH 串联）。
- **原生文件选择**：新增 `connection_pick_file`（Windows `comdlg32` `GetOpenFileNameW` / `GetSaveFileNameW`、macOS `osascript`、Linux `zenity`），支持 SQLite 打开/新建与 TLS/SSH 证书私钥选择。
- **数据库与 Schema 选择**：新增 `connection_discover_catalog`（PG `pg_database` + `information_schema.schemata`、MySQL `SHOW DATABASES`、SQLite `PRAGMA database_list`），支持在连接向导和侧边栏右键直接切换并经 `search_path` 下推（PG）。
- **真实连接测试、失败诊断与状态恢复**：新增 `connection_test`（分阶段耗时 + 结构化脱敏诊断 + 排查建议 + 重试）与 `connection_reconnect`（启动失败/离线连接保留为 `Degraded` 并在侧边栏直接重试恢复，恢复时强制递增 `conn_generation` 并自动撤销旧 `WriteCapability`）。
- **待补充验证**：当前本地环境未运行真实 PostgreSQL / MySQL / OpenSSH 服务端，在线 PG/MySQL TLS mTLS、SSH 跳板机与 macOS `.app` 实机仍需在目标环境完成回归。

### P0-B 对象资源树 v2（已完成首轮实现，待真实 PG/MySQL 在线环境复测）

- **统一对象模型**：扩展 `SchemaSnapshot` 与 `compute_full_schema_hash`，覆盖 `schemas`、`tables`、`views`（含物化视图标记）、`indexes`、`triggers`、`routines`（Functions / Procedures），由对象树、`SchemaDiff` 和 `ER Diagram` 共享同一模型。
- **按需加载与单对象刷新**：新增 IPC 命令 `schema_list_objects` 与 `schema_object_detail`（受 `ConnectionRegistry` `(conn_id, generation)` 校验），支持按分类按需加载、仅刷新单个对象并原地补丁更新，以及读取真实数据库原生 `CREATE` DDL。
- **对象搜索与安全删除**：前端对象树支持按名称、列名、列数据类型、对象类型关键词（`view`/`index`/`trigger` 等）实时搜索；删除对象前强制名称二次确认并经 Rust `DefaultSqlGuard`（已修复 `DROP MATERIALIZED VIEW` 目标对象提取）、`PROD WriteCapability` 与 AEAD 审计。
- **示例对象**：内置 `sample_ecommerce.db` 幂等增加索引（`idx_orders_user_status`、`idx_products_sku`）、视图（`v_vip_orders`）与触发器（`trg_orders_bump_version`）。

### P0-C SQL 控制台 v2（已完成首轮实现，待真实 PG/MySQL 在线环境复测）

- **CodeMirror 6 专业 SQL 编辑器**：替换原生 textarea 为 CodeMirror 6（支持行号、代码折叠、括号匹配、多光标、查找替换 `Ctrl+F`/`Ctrl+H`、暗/亮主题联动），按引擎切换 SQLite / PostgreSQL / MySQL 方言高亮，并接入基于实时 `SchemaSnapshot` 的表/视图/列/别名（如 `FROM orders o` → `o.`）/例程自动补全。
- **SQL 脚本执行**：`sql_analyze` 按方言切分 SQL 并提供 CodeMirror 行列诊断。纯查询脚本依次执行，每条有独立结果页签。Auto-commit 下可选中多条 `INSERT`、带 `WHERE` 的 `UPDATE` / `DELETE`，按 `Ctrl+Enter` 在同一事务内执行，全部成功后提交，失败时停止并回滚。DDL、需确认的操作和手动事务仍逐条执行。详见[权限和审计边界](security/capabilities.md#12-p0-c-sql-控制台-v2-新增命令安全边界)。
- **MySQL 示例数据**：已有 `users`、`products`、`orders`、`order_items` 表时，可将[电商示例脚本](../scripts/mysql-ecommerce-seed.sql)整段粘贴到测试库控制台执行。脚本用 [`JSON_OBJECT` 构造含引号的值](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/json.html)，根据用户名、SKU 和订单号查找外键，只补缺失记录。[InnoDB 回滚后已分配的自增值可能留空](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/innodb-auto-increment-handling.html)，直接写死主键可能导致[外键校验失败](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/create-table-foreign-keys.html)。
- **显式事务会话与 Savepoint**：新增 `SqlTransactionManager` 与 `sql_tx_*` IPC（`Auto-commit` 开关、`BEGIN`、`COMMIT`、`ROLLBACK`、`SAVEPOINT` 创建/回滚至/释放、事务内执行），绑定 `(conn_id, generation, owner_id)` 并在连接撤销/重连、关闭 Tab 或销毁窗口时自动回滚释放底层连接。
- **命名参数绑定、原生只读 EXPLAIN 与结果直出导出**：支持 `:param` / `{{param}}` 无损参数绑定（BIGINT/DECIMAL 零 JS `Number` 转换）；支持 SQLite `EXPLAIN QUERY PLAN`、PostgreSQL `EXPLAIN (FORMAT JSON, COSTS TRUE)`、MySQL `EXPLAIN FORMAT=JSON` 结构化节点树与原始输出切换（只读模式绝不执行 `EXPLAIN ANALYZE`）；扩展 `export_start` 支持将只读查询结果直接经 Rust `MaskingPolicy` + `ScopedExportPath` 原子流式导出为 CSV/JSON/SQL；新增持久化脱敏查询历史（`query_history_list` / `query_history_record`）检索与一键回填。

### P0-D DataGrid v2（已完成首轮实现，待真实 PG/MySQL 在线环境复测）

- **多列过滤与服务端下推**：支持多条件 `AND` / `OR` 过滤构建器（`= / != / > / >= / < / <= / LIKE / NOT LIKE / IN / IS NULL / IS NOT NULL`）与服务端排序下推；新增 `grid_table_count`（经 `DefaultSqlGuard` 校验）提供精确总行数、页码直跳与数据过期刷新提示。
- **列配置与冻结**：支持列显示/隐藏、左右重排、左侧 Sticky 冻结与拖拽调整列宽，并同步复用于 SQL 控制台结果集。
- **多单元格选区、多格式复制、粘贴与批量填充**：支持矩形选区（点击 / `Shift+点击` / 拖拽）、`Ctrl+C`（TSV）、右键多格式复制（TSV / CSV / JSON / Markdown / SQL INSERT，严格基于已脱敏视图且无损保留 19 位 BIGINT）、`Ctrl+V` 多单元格粘贴及选区批量填充（全部走类型校验与乐观锁暂存）。
- **类型感知编辑器与表单视图**：支持布尔下拉、ENUM 下拉、日期输入、JSON 美化校验弹窗、高精度整数/小数校验，以及可直接在右侧抽屉编辑的表单视图（[RowInspector.tsx](file:///d:/project/github-project/rivet-db/src/grid/RowInspector.tsx)）。
- **FK Peek & Jump 与按需 BLOB 查看器**：新增 `grid_fk_peek`（强制 `MaskAction::ForeignKeyPeek` 脱敏）与一键跳转到目标表定位；新增 `grid_read_blob`（按主键读取完整 BLOB、自动识别 PNG/JPEG/PDF/UTF-8 并在 `MaskingPolicy` 下阻断 `Secret`/`Token` 列）。

### P0-E Schema Designer v2（已完成首轮实现，待真实 PG/MySQL 在线环境复测）

- **全量表结构与约束设计**：升级 `SchemaDraft` 与 [SchemaDesigner.tsx](file:///d:/project/github-project/rivet-db/src/schema/SchemaDesigner.tsx)，支持列（含自增、默认值、字段注释）、复合主键、普通索引 / 唯一约束（含 PG 算法与部分索引 `WHERE`）、`CHECK` 约束、完整外键（含 `ON DELETE` / `ON UPDATE` 级联动作）以及表注释 / 字符集 / 排序规则编辑。
- **三引擎方言准确迁移规划与对象级 Diff**：SQLite / PostgreSQL / MySQL DDL 规划器生成方言正确的建表与改表迁移 SQL，显式标注锁影响与 SQLite 需表重建的变更（绝不静默生成非法 `MODIFY COLUMN`）；同步输出变更前后对象级 `diffSummary`。
- **计划绑定、破坏性确认与失败保留恢复**：`MigrationPlan` 严格绑定 `(conn_id, generation, schema_hash, TTL 600s)` 并向前端展示绑定摘要与有效期；破坏性 DROP 默认注释且启用后强制准确表名二次确认；`ddl_execute` 仅在事务 `COMMIT` 成功后消费计划，若前检失败或数据库执行回滚，均保留原计划、落盘 `failed` 状态 AEAD 审计记录并返回结构化恢复建议，支持直接在界面排查后重试或重新 Dry-Run。

## 4. P1 运维闭环整改记录（首轮已实现 — 待在线 PG/MySQL 实库复测）

- **P1-A 逻辑备份与安全事务恢复**：新增 `backup_start`、`restore_preview`、`restore_execute`，打通受控 `ScopedFileRegistry` + `AtomicTempFile` 逻辑 SQL 备份（SQLite / PostgreSQL / MySQL 三引擎均已升级为逐行流式写盘，默认 `Masked` 脱敏、`UnmaskedAuthorized` 需 `WriteCapability`、无损保留 `BIGINT`/`DECIMAL`、支持取消与 AEAD 审计）与单事务原子恢复（Rust `DefaultSqlGuard` 预检、破坏性语句目标名确认、PROD `WriteCapability`、任一语句报错自动全量 `ROLLBACK`）。
- **P1-B AEAD 审计日志浏览器、合规报告导出与自定义 PII 脱敏规则**：新增 `audit_list` / `audit_detail` / `audit_export`（支持多维筛选、Rust 端 ChaCha20-Poly1305 标签与 `key_ref` AAD 实时防篡改验签、紧凑 JSON 脱敏预览以及经单次 `ScopedExportPath` 原子导出的 CSV/JSON 合规报告）以及 `pii_rule_list` / `pii_rule_save` / `pii_rule_delete`（持久化至 `rivet_meta.db::pii_rules` 并实时同步到 `DefaultMaskingPolicy`，且不可降级内置 `Secret`/`Token` 检测）。
- **P1-C 活动监控、会话取消与工作区持久化**：新增 `activity_snapshot` / `activity_cancel_session`（实时观测本地流式任务、传输/备份任务、未提交显式事务、SQLite 存储 PRAGMA 遥测与 PG `pg_stat_activity` / MySQL `processlist` 阻塞会话，支持安全取消与 `control_pool` `Kill Query`）；新增 [OpsWorkbench.tsx](file:///d:/project/github-project/rivet-db/src/ops/OpsWorkbench.tsx) 统一运维入口及无敏感信息的标签页工作区持久化恢复。
- **P1-D 跨表/跨连接数据迁移与同步 + 可视化列映射 + 已保存查询文件夹树**：新增 `data_diff_preview` / `data_sync_execute`，支持同库或跨库（SQLite / PG / MySQL）基于 `ValueEnvelopeV2` 的无损数据差异预览（样本经 `DefaultMaskingPolicy` 脱敏）、可视化源列→目标列映射编辑器（自动同名匹配 + 跨列名重映射 + 重复目标列拦阻）与 `MigrateAppend` / `UpsertSync` / `FullMirror` 单事务原子同步（强制 PROD 源/目标 `WriteCapability`、跨环境脱敏保护与破坏性表名二次确认）；升级侧边栏已保存查询面板支持搜索、Pin 置顶与可折叠文件夹树。

## 5. 后续扩展（M4 路线图）

Redis 工作台（`SCAN` 替代 `KEYS *`、Pub/Sub 连接隔离）、BYOK/Ollama AI Schema-Only 助手、基于 `schema_hash` 版本化的交互式 ER 图与同引擎 Schema Diff 将按独立 ADR 与 `T4-*` 任务增量落地。
