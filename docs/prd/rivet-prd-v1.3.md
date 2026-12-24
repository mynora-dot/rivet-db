# Rivet 现代化数据库客户端 — 详细产品需求与架构基线文档 (PRD v1.3)

> **版本**：v1.3（安全边界与 Rust/Tauri 2 工程架构纠偏版） | **更新日期**：2026-12-24 | **目标平台**：macOS（Apple Silicon / Intel）+ Windows（x64） | **技术栈**：Tauri 2 + Rust + React/TS/Tailwind | **发布模式**：GitHub 开源免费项目

## 版本演进与架构纠偏记录（v1.2 -> v1.3）

基于针对 v1.2 文档与原型的严格架构审计，v1.3 对以下关键 P0/P1 架构风险进行了彻底收敛与重新设计：

1. **生产安全边界下沉至 Rust + 数据库权限层（P0-1 / P0-2 / P0-3 / P0-4）**：
   - 废除"正则首词判断"，改由 Rust 侧按方言词法分析/解析器执行 **Fail-Closed（无法解析即拒绝）** 策略，默认拒绝多语句拼接，显式识别写 CTE（`WITH ... INSERT/UPDATE/DELETE`）、`EXPLAIN ANALYZE`、`CALL`、`DO $$`、`PREPARE/EXECUTE`。
   - 临时解锁改为 **Rust 持有单调时钟（`Instant`）+ 系统凭证/生物二次认证 + 审计工单理由 + 短期 Capability 令牌**，并配合数据库只读事务/只读角色，断线/超时/窗口切换自动复锁。
   - **统一 `MaskingPolicy` 下沉至 Rust 结果数据层**：网格、SQL 结果、导出、复制、外键穿透、AI 上下文统一走同一脱敏管线，杜绝视图层脱敏但导出明文泄露。
   - **明确审计与回滚边界**：数据网格行编辑支持同事务锁定/乐观锁校验与 before/after 审计；任意 SQL 仅提供不可篡改审计与重放，**不承诺无损自动逆向回滚**。
2. **Rust / Tauri 2 底层技术契约落地纠偏（P0-5 / P0-6 / P0-7 / P0-8 / P0-10 / P0-12）**：
   - 明确 `sqlx::Database` 非 `dyn`-compatible，改用 Rivet 自有 object-safe 抽象 + 引擎枚举分派（Enum Dispatch）。
   - 大结果集与导入/导出改用 **Tauri 2 `Channel` + `TaskManager` 有界背压流**，替代普通 JSON Event。
   - 按引擎分别定义查询取消语义（MySQL 控制连接 `KILL QUERY` + 回滚重置、PG `pg_cancel_backend` + PID/权限核验、SQLite `InterruptHandle`），区分"已发信号"与"确认终止"。
   - 定义统一 `ValueEnvelope` 协议覆盖有/无符号 `BIGINT`、任意精度 `DECIMAL`、`NaN/Infinity`、`BLOB`、`UUID`、`TIMESTAMPTZ`、`JSON`，全链路禁止浮点强转。
   - 补齐 **Tauri 2 Capability & CSP 安全基线** 与凭证库引用（`credential_ref`）规范。
3. **务实的研发路线图重排与 Phase 0 三大 Spike（P1-1）**：
   - 裁剪首期范围过载：先以 **SQLite + 单引擎深打通**，随后依次落地 MySQL/PG、导入导出，将 Redis / AI / ER / Schema Diff 排至核心稳定后，并强制要求先通过 3 个 Phase 0 技术 Spike。

---

# 1. 产品背景与核心定位

## 1.1 现有工具痛点与产品公式

- **Navicat Premium**：商业授权昂贵，传统桌面 UI 繁杂，缺乏键盘效率流与现代暂存保护。
- **DBeaver**：Java/Eclipse 技术栈冷启动慢、内存高、交互割裂。
- **DataGrip**：重型 IDE 定位，日常轻量查数与快切库偏重。
- **TablePlus**：轻量现代，但免费版限制多、Windows 体验弱于 macOS、缺乏内置安全护栏与工程辅助。

**Rivet 产品公式**：TablePlus 的原生轻量质感 + Navicat 的高频实用度 + Linear/Raycast 键盘效率流 + **后端可验证的生产安全护栏**。

## 1.2 明确的非目标边界

- 不做重型 BI 商业智能仪表盘与复杂图表大屏。
- 不做定时 ETL 调度平台与集群底层监控运维（主从复制拓扑/慢日志采集 Agent）。
- 不做强绑云端账号或默认上传真实业务行数据的黑盒 AI 聊天侧边栏。
- 首期不做冷门商业闭源数据库（Oracle、DB2、SQL Server 等）。

---

# 2. 核心功能规格（按安全优先与工程可落地重构）

## 2.1 连接管理、URI 解析与系统凭证安全

1. **多环境连接管理**：支持分组管理与环境色标 `DEV`（绿）/ `STAGING`（蓝）/ `PROD`（琥珀），顶部环境条与窗口上下文**严格绑定当前激活标签页所属连接**，禁止出现"标题栏显示 PROD 而主工作区显示 DEV"的错位状态。
2. **连接 URI 容错解析**：支持 `mysql://`、`postgres(ql)://`、`redis(s)://`、`sqlite://`，逐段安全解码（杜绝非法百分号编码导致未捕获 `URIError`），覆盖 IPv6、TLS 参数、Redis DB 索引与 Windows 本地路径，解析日志中强制对密码脱敏。
3. **凭证零明文落盘（Keyring 规范）**：`rivet_meta.db` 仅保存 `credential_ref` 引用标识；数据库密码、SSH 口令与 AI API Key 统一由 Rust `keyring` 写入 macOS Keychain / Windows Credential Manager，**绝不进入 `localStorage`、日志、历史记录或 IPC 错误信息**；当系统凭证库不可用时明确报错阻断，不降级为明文存储。

## 2.2 四层生产安全护栏（后端强约束，非 UI 装饰）

1. **视觉防呆层**：`PROD` 标签页激活时，顶部展示 2px 琥珀警示条与环境徽章。
2. **后端强制只读锁 & 二次认证临时解锁**：
   - `PROD` 连接默认启用只读模式；数据库会话层同步设置只读事务（`SET SESSION TRANSACTION READ ONLY` / SQLite `SQLITE_OPEN_READ_ONLY`）或推荐绑定只读 DB 角色。
   - **解锁机制**：由 Rust 持有连接级安全状态与单调时钟（`std::time::Instant`）；解锁必须输入审计工单/理由并通过系统凭证或二次确认，后端签发短期 `write_capability`（默认 15 分钟），每次写 IPC 必须携带有效 capability；超时、断线、重连或切换窗口配置策略触发自动复锁。
3. **Rust 侧按方言 SQL 词法/语法安全守卫（Fail-Closed）**：
   - 前端静态检查仅作即时 UI 预警；**最终裁决权位于 Rust 后端**。
   - 使用按方言词法分析/解析器（如 `sqlparser-rs`），处理 `--` / `/* */` / MySQL `#` 注释与 Unicode 空白。
   - **默认拒绝多语句拼接（Multi-statement）**；无法完整解析时一律 **Fail-Closed 拒绝执行**。
   - 只读模式下显式拦截写 CTE（`WITH ... INSERT/UPDATE/DELETE`）、`EXPLAIN ANALYZE`、`CALL`、`DO $$`、`PREPARE/EXECUTE`、`MERGE`、`COPY`、`VACUUM`。
   - 高危拦截按**单条语句**独立判定（防止第二条语句的 `WHERE` 掩盖第一条无 `WHERE` 的 `DELETE/UPDATE`），命中 `DROP` / `TRUNCATE` / 无 `WHERE` 的 `DELETE/UPDATE` / `ALTER DROP COLUMN` 时强制要求手动输入目标表名二次确认。
4. **数据层统一 PII 脱敏掩码（`MaskingPolicy`）**：
   - 脱敏逻辑位于 Rust 结果管线层而非视图渲染层，**网格浏览、SQL 查询结果、CSV/JSON/SQL 导出、剪贴板复制、外键穿透与 AI 上下文强制经过同一 `MaskingPolicy`**。
   - 不仅依赖列名正则，还支持连接/表级敏感列标注与结构化内容识别；全局关闭脱敏视为高危操作；单行明文查看必须具备短时自动过期与审计记录。
5. **诚实的审计快照与并发保护边界**：
   - **数据网格行编辑**：提交前采用主键 + 版本列/原值乐观锁校验（避免覆盖他人并发更新），并在同一事务内记录加密、限大小、有保留期的 before/after 变更审计。
   - **任意 SQL 写操作**：仅记录不可篡改的执行审计日志与语句重放信息（对敏感参数可选脱敏），**明确不承诺自动生成无损逆向回滚 SQL**（规避触发器、级联删除、非确定性函数导致的错误回滚）。

## 2.3 现代化数据网格（Data Grid）

- **高性能分页与虚拟滚动**：采用后端 Keyset / Cursor 分页（可选每页 `50 / 100 / 500 / 1000` 行，带上下页与总页数指示），前端接入 TanStack Virtual；搜索/排序优先下推至数据库并对即时筛选做防抖。
- **精确类型协议（`ValueEnvelope`）**：所有字段以 `{ kind, text, binary_preview, precision, scale, nullable, pii_class }` 传输，支持有/无符号 `BIGINT`、任意精度 `DECIMAL`、`NaN/Infinity`、`UUID`、`BLOB`（默认截断，抽屉按需加载）、`TIMESTAMPTZ`、`JSON/JSONB`；**前端严禁对 `BIGINT`/`DECIMAL` 使用 `Number`/`parseFloat`**。
- **暂存式编辑与桌面交互**：双击行内编辑、批量删增、浮动毛玻璃暂存条（预览事务 SQL / 全部撤销 / `Mod+S` 提交）；支持列显隐、外键穿透预览（FK Peek & Jump）、右侧行详情抽屉（JSON 格式化高亮），以及桌面级右键菜单（按值过滤、复制值/SQL `IN`/JSON/Markdown、设 `NULL`、克隆行——全部遵循 `MaskingPolicy`）。

## 2.4 SQL 控制台与取消模型

- **编辑器**：行号、语法高亮、一键格式化、Schema 感知补全、安全 `LIMIT 1000` 开关、多语句返回 `StatementResult[]` 多结果集 Tab。
- **按引擎差异化的查询取消模型**：
  - 每个运行中查询绑定独占会话连接、`TaskId` 与取消句柄；关闭标签页必须同步触发取消并清理资源。
  - **MySQL**：通过独立控制连接执行 `KILL QUERY <processlist_id>`，取消后强制执行事务回滚或连接重置。
  - **PostgreSQL**：核验角色 `pg_signal_backend` 权限与 backend PID + 连接指纹后调用 `pg_cancel_backend`。
  - **SQLite**：持有同一连接的 `InterruptHandle` 中断执行。
  - 状态反馈严格区分「取消信号已发送」与「服务端已确认终止」。
- **EXPLAIN 执行计划**：直接解析目标引擎真实 `EXPLAIN` 输出（JSON/Text），绝不在客户端硬编码猜测 Cost 或索引命中。

## 2.5 表结构设计器、导入导出与高阶模块（后置迭代）

- **表结构设计器（新建/修改）**：按引擎独立实现 DDL AST 与 Migration Planner（按方言转义标识符，严禁跨引擎硬拼 `MODIFY COLUMN` 或 SQLite `BIGINT AUTOINCREMENT`）；执行前校验主键唯一性、重复列名、非法默认值，并提供锁表影响与 Dry-Run 预览。
- **流式导入导出**：导出通过 Tauri Dialog + Scoped FS 写入临时文件后原子替换（支持 UTF-8/BOM、CSV/JSON/SQL、进度与取消）；CSV 导入使用符合 RFC-4180 的后端解析器，按引擎真实生成 `INSERT / UPSERT / IGNORE` 批量事务与错误行日志。
- **Redis 工作台（Phase 4）**：生产/预发环境禁止阻塞式 `KEYS *`，强制改用游标 `SCAN`；CLI 做写锁校验与命令白名单，不支持的命令必须明确报错；区分多路复用连接（Multiplexed）与独立连接（Pub/Sub、阻塞命令）。
- **跨环境 Schema Diff（Phase 4）**：基于规范化 `SchemaSnapshot` 对比表、视图、字段、类型、非空、默认值、主键、索引列序/唯一性、外键与注释；同引擎生成迁移计划（危险 `DROP` 默认注释与二次确认），跨引擎仅输出差异报告不生成直接可执行脚本。
- **隐私可控 BYOK AI 副驾（Phase 4）**：支持本地 Ollama 与主流 BYOK Provider；Prompt 构造器实行白名单字段组装，默认剥离 SQL 字面量、注释、报错堆栈、连接 URI、历史记录与所有行数据；支持 `Mod+I` 内联 Diff、报错诊断、EXPLAIN 调优与 DDL 评审；所有 AI 生成的写语句强制过后端安全护栏。

---

# 3. 桌面端 UI/UX 与安全基线

## 3.1 视觉、响应与毛玻璃克制边界

- **中性炭灰暗色 + 高对比浅色双主题**：默认 `#0D0E12 / #12141A / #181B23` + 1px 极细分割线 + 克制靛蓝 `#6366F1`；中文字重 `400/500/600/700`；等宽数字 `tabular-nums`；全站统一 Lucide SVG，零 Emoji。
- **毛玻璃（`backdrop-filter`）严格边界**：仅允许用于命令面板（`Mod+K`）、模态弹窗、内联 AI 浮条（`Mod+I`）与底部浮动暂存条；右键菜单、外键预览、列显隐等普通 Popover 使用不透明高对比浮层，避免多层模糊嵌套与 WebView2 性能损耗。
- **窄窗口自适应（>= 900px 无横向溢出）**：窗口宽度低于 `1160px` 时，右侧行详情自动转为覆盖抽屉、侧边栏收窄至 `186px`、工具栏优雅折行，保证主数据区可读且无页面级横向滚动。
- **快捷键作用域管理**：全局快捷键（`Mod+K`、`Mod+I`、`Mod+Enter`、`Mod+S`、`Mod+T`、`Mod+W`）按当前焦点与模态状态隔离，打开模态框时严禁误触发背景标签页的 SQL 执行或提交。

## 3.2 Tauri 2 安全基线（Capabilities & CSP）

- **显式 Capability Matrix（`src-tauri/capabilities/`）**：按窗口粒度配置每个 IPC Command 的 `allow/deny`，严禁暴露无约束通用文件系统读写或任意 URL 代理命令。
- **严格 CSP**：配置 `tauri.conf.json` 安全策略，限制内联脚本与远程源（AI 请求由 Rust 后端受控发出，不在 WebView 放开任意外网源）。
- **Scoped FS & Dialog**：导入/导出路径与 SQLite 文件路径仅通过系统原生文件选择对话框授权访问。

---

# 4. Rust 后端核心架构与 IPC 契约

## 4.1 Object-Safe 引擎抽象与 SQLite 专属 Worker 线程模型

`sqlx::Database` 包含大量关联类型，并非 `dyn`-compatible；同时 `rusqlite::Connection` 非 `Send/Sync`，不可跨线程共享或绑定借用 Future。因此：

- 业务层采用自有异步接口 + **Enum Dispatch**（`EngineDriver::Sqlite | Mysql | Postgres`），所有跨边界请求与分块均为 owned 数据。
- **SQLite 专属 Worker 线程**：每个查询任务由独占 worker 线程打开并持有独立 `rusqlite::Connection` 与 `InterruptHandle`，彻底规避 `E0277` / `E0621` 并发与生命周期冲突。

```rust
pub trait RivetDriver: Send + Sync {
    fn capabilities(&self) -> DriverCapabilities;
    fn ping(&self) -> BoxFuture<'_, Result<PingInfo>>;
    fn schema_snapshot(&self, db: &str) -> BoxFuture<'_, Result<SchemaSnapshot>>;
    fn query_stream(&self, req: QueryRequest, cancel: CancelToken) -> BoxStream<'_, Result<RowChunk>>;
    fn execute_tx(&self, req: TxWriteRequest, cap: &WriteCapability) -> BoxFuture<'_, Result<TxResult>>;
}
```

## 4.2 流式任务模型（`TaskManager` + Tauri `Channel` + 显式 Credit/ACK 背压）

`Channel::send()` 成功仅表示 IPC 投递成功，不代表前端已完成消费。Rivet 采用**显式 Credit + 序号 ACK 协议**实现真有界背压：

- **分块约束**：单块 `<= 500` 行且序列化 JSON `<= 256 KiB`，`seq` 从 `0` 严格递增连续。
- **有界窗口**：`max_in_flight = 4`（初始额度 4 块）；未确认块达上限时 worker 阻塞等待，暂停 ACK 10 秒内读取计数与内存 RSS 保持稳定；超时未收到 ACK 自动取消任务。
- **防伪造与去重 ACK**：仅接受 `next_expected_ack <= ack_seq < next_sent_seq` 的合法 ACK；重复 ACK、超前 ACK、错误 owner/window/generation 的 ACK 一律拒绝且**绝不增加额度**。
- **单一终态与 ACL 绑定**：每个 `task_id` 强绑定 `(window_label, webview_label, origin, conn_generation, owner_id)`，且整个生命周期保证**至多且恰好发射一次终态事件**（`Completed | Cancelled | Failed`）。

| IPC Command | 参数摘要 | 返回/流式机制 | 安全与清理语义 |
| :---- | :---- | :---- | :---- |
| `task_start` | `req, on_event: Channel<StreamEvent>` | `TaskHandle { task_id, conn_generation }` | 校验窗口/来源/代次 ACL；有界 chunk + `max_in_flight = 4` |
| `task_ack` | `task_id, ack_seq, owner_id, conn_generation` | `AckResult` | 校验 ACL 与序号边界，按实释放额度 |
| `task_cancel` | `task_id, owner_id, conn_generation` | `CancelAck (Signaled / Terminated)` | 触发 `InterruptHandle` / 引擎取消，唤醒阻塞 worker，回收连接 |
| `conn_unlock_prod` | `conn_id, reason, reauth_token` | `WriteCapability (TTL 15m)` | 单调时钟控制，断线/超时自动失效 |
| `grid_commit_tx` | `conn_id, table, changes, write_cap` | `CommitResult + AuditId` | 同事务乐观锁校验 + 写前加密审计 |
| `export_start` / `import_start` | `scoped_path, format, options, on_progress: Channel` | `TaskId` | 原子文件写入，取消时自动清理半成品文件 |

---

# 5. 务实的渐进式路线图与 Phase 0 强制 Spike

## 5.1 进入 Phase 0 前必须完成的 3 个技术 Spike（全部通过后才展开业务功能）

1. **Spike 1 — 安全 IPC + 流式任务验证**：搭建 Tauri 2 最小双端工程（含 `capabilities/`、严格 CSP、无边框标题栏拖拽与 macOS/Win 窗口控制），通过 `Channel` 分块流式传输 10 万行 SQLite 数据，实测背压、主动 Cancel 与关闭窗口清理。
2. **Spike 2 — 驱动与高精度 `ValueEnvelope` 验证**：仅实现 SQLite + PostgreSQL 两个最小驱动（Enum Dispatch），建立边界值自动化测试，验证 `i64`/`u64` 雪花 ID、38 位 `DECIMAL`、`NaN/Infinity`、`NULL`、`JSONB`、`BLOB`、`TIMESTAMPTZ` 的无损往返。
3. **Spike 3 — 生产安全护栏真实库验证**：连真实 MySQL 8 与 PostgreSQL 16，验证只读角色/事务、二次认证临时解锁、多语句/CTE/过程调用/`EXPLAIN ANALYZE` 拦截、`KILL QUERY` 与 `pg_cancel_backend`、并发乐观锁冲突提示。

## 5.2 修正后的分阶段路线图（面向单人/小团队可执行节奏）

| 阶段 | 目标范围 | 退出验收标准（含基准测量） |
| :---- | :---- | :---- |
| **Phase 0（2-3 周）** | 完成上述 3 个 Spike + `keyring` 凭证存储 + CI 双端编译骨架 + 开源治理基础文件 | 三大 Spike 自动化测试全绿；双端打包启动正常 |
| **Phase 1（3-4 周）** | **SQLite 完整闭环**：内置示例库、虚拟滚动与分页网格、SQL 控制台、结果集、本地历史、双主题与 `Mod+K` | 在约定测试集（10 万行 SQLite）实测冷启动、滚动帧率与零崩溃 |
| **Phase 2（4-5 周）** | **首款服务端关系库（PostgreSQL 或 MySQL 二选一）+ 完整生产安全护栏**：暂存事务写入、乐观锁、PII 统一脱敏、加密审计日志、SSH/SSL | 通过全套多语句/CTE/导出脱敏安全回归测试 |
| **Phase 3（4-5 周）** | **第二款关系库（补齐 MySQL/PG）+ 流式导入导出 + 表结构设计器** | RFC-4180 CSV/JSON 导入与原子导出稳定可用，双端公开发布 v1.0 |
| **Phase 4（v1.5+）** | **差异化扩展**：Redis 专属工作台（`SCAN` + 连接分离）、BYOK + Ollama 隐私 AI 副驾、交互式 ER 图（按 Schema Hash 版本化布局）、同引擎 Schema Diff | 每项作为独立模块迭代，不影响主干轻量与安全基线 |

---

# 6. 推荐文档与工程协作目录结构

```
rivet-db/
  ├── docs/
  │   ├── prd/
  │   │   └── rivet-prd-v1.3.md             # 当前唯一生效 PRD（ASCII slug）
  │   ├── prototype/
  │   │   └── rivet-prototype.html          # 高保真交互原型（标注 Prototype Mock）
  │   ├── archive/                          # 已废止历史版本（v1.0 NovaDB / v1.2）
  │   ├── adr/                              # 架构决策记录（待 Phase 0 建立）
  │   ├── security/                         # 威胁模型与 Tauri Capability 矩阵
  │   └── api/                              # Rust/TS IPC Schema 契约
  ├── src/                                  # React + TypeScript + Tailwind 前端
  └── src-tauri/                            # Rust 后端与 capabilities/
```
