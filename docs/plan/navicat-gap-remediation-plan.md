# Rivet 数据库客户端功能补齐计划

> 目标：让 Rivet 从“安全内核和功能模块齐全的阶段性版本”推进到可以替代 Navicat / DBeaver / Beekeeper Studio 完成日常数据库工作的桌面客户端。
>
> 适用版本：Rivet 0.1.x → 1.0
>
> 相关基线：
>
> - [产品 PRD](../prd/rivet-prd-v1.3.md)
> - [系统架构](../architecture/system-architecture.md)
> - [发布说明](../release-v1.0.md)

## 1. 产品判断

当前项目的安全和底层工程基础已经比较强，已有：

- SQLite / PostgreSQL / MySQL 三引擎；
- Redis 工作台；
- SQL Guard、生产只读锁、临时 WriteCapability、Keyring；
- ValueEnvelope 高精度数据协议；
- PII 脱敏、乐观锁网格编辑、加密审计；
- 流式查询、CSV 导入、CSV/JSON/SQL 导出；
- ER 图、Schema Diff、DDL Migration Planner、Schema-Only AI。

当前最大的缺口不是继续增加高级模块，而是补齐用户每天都会走的基础闭环：

```text
连接数据库
  → 浏览完整对象树
  → 打开表和查询
  → 快速写 SQL
  → 筛选 / 编辑 / 复制数据
  → 执行 / 取消 / 查看计划
  → 导出 / 备份 / 回溯
```

后续开发应优先补齐这个闭环，再扩展更多数据库驱动和 AI 能力。

## 2. 当前实现与 PRD 的主要差异

### 2.1 连接管理

PRD 计划支持连接分组、环境管理、SSH / TLS 等配置。当前桌面连接表单主要覆盖 Host、Port、数据库、用户名、密码和基础 TLS 开关，连接请求 DTO 也没有完整的分组、SSH、代理、证书字段。

需要补齐：

- 连接分组、收藏、排序、标签；
- SSH Tunnel；
- HTTP / SOCKS 代理；
- PostgreSQL / MySQL CA、客户端证书和私钥引用；
- SQLite 原生文件选择器；
- 数据库 / Schema 选择器；
- 自动重连、连接健康状态、重试；
- 连接配置导入 / 导出。

### 2.2 对象资源管理器

当前左侧对象树主要展示 `TABLES`。Schema DTO 以表、列、外键、行数估计为主。

需要增加：

- Views；
- Indexes；
- Triggers；
- Functions / Procedures；
- Sequences；
- Materialized Views；
- Partitions；
- Extensions；
- Users / Roles / Grants；
- 对象源码查看、复制 DDL、刷新单个对象；
- 对象级搜索和延迟加载。

### 2.3 SQL 控制台

当前 SQL 控制台使用原生 textarea、自定义高亮和基础格式化。PRD 计划中的 Schema 感知补全、多结果集 Tab、完整执行计划解析还没有形成完整用户体验。

需要增加：

- CodeMirror 6 或 Monaco；
- Schema 感知补全；
- SQL 语法诊断和错误定位；
- 查找 / 替换、代码折叠、多光标；
- SQL 模板和参数绑定；
- 只读多语句执行，每条语句独立结果 Tab；
- 事务模式、Auto-commit、Commit、Rollback、Savepoint；
- 查询结果集直接导出；
- PostgreSQL / MySQL / SQLite 原生 EXPLAIN 展示；
- 查询耗时、扫描行数、影响行数、取消状态。

写操作仍必须由 Rust SQL Guard 和 WriteCapability 最终裁决，不能把安全判断下放到前端。

### 2.4 数据网格

当前网格已经具备虚拟滚动、Keyset 分页、暂存编辑、乐观锁提交、行详情和基础右键菜单，但日常编辑体验仍不够成熟。

需要增加：

- 多列过滤器和 AND / OR 条件；
- 服务端过滤、排序和搜索；
- 列隐藏、显示、重排、冻结、宽度调整；
- 多单元格选择、复制、粘贴、批量填充；
- TSV / CSV / JSON / Markdown / SQL 多格式复制；
- 布尔、日期、枚举、JSON、数值、BLOB 等类型编辑器；
- BLOB 完整查看和按需加载；
- 外键 Peek & Jump；
- 表单视图；
- 精确总数、页码跳转、加载状态和数据过期提示；
- 查询结果集和表数据使用一致的复制、脱敏、导出策略。

### 2.5 Schema Designer 和 DDL

当前设计器主要围绕列、默认值、主键和非空属性。

需要增加：

- Index；
- Unique Constraint；
- Check Constraint；
- Composite Primary Key；
- 完整 Foreign Key 编辑；
- Generated / Identity Column；
- Comment、Collation、Charset；
- Partition；
- Trigger；
- 视图和函数源码；
- 迁移历史、失败重试、DDL 影响说明；
- 结构变更前后的对象级 Diff。

### 2.6 数据传输、备份和恢复

当前主要覆盖 CSV 导入以及 CSV / JSON / SQL 导出。

需要增加：

- SQL 查询结果直接导出；
- TSV、JSONL、Excel、Parquet 等格式；
- PostgreSQL / MySQL 逻辑备份和恢复；
- 表到表复制；
- 连接到连接数据迁移；
- 数据对比和数据同步；
- 列映射、类型转换、默认值策略；
- 导入失败行下载；
- 可取消、可恢复的长任务；
- 可选的定时任务。

### 2.7 监控、审计和协作

后端已经有审计和取消基础，但用户界面还不能完整查看这些信息。

需要增加：

- 活动查询；
- 锁等待和长事务；
- 连接池状态；
- 慢查询；
- 当前会话和取消操作；
- 审计记录浏览、过滤、导出；
- PII 规则编辑器；
- 明文查看记录；
- 已保存查询文件夹、Pin、搜索和版本历史；
- 工作区恢复；
- 团队共享查询和冲突处理。

## 3. 实施优先级

### P0：日常使用闭环

#### P0-A 连接向导 v2（首轮已实现 — 待在线 PG/MySQL/SSH 环境实测）

验收标准：

1. 可以通过 UI 配置 SQLite 文件、PostgreSQL、MySQL 的常用连接。✅ 已打通（含原生文件选择）
2. 可以配置 SSH Tunnel、TLS CA、客户端证书引用和代理。✅ 已打通（Keyring 存储 + OpenSSH 隧道 + HTTP/SOCKS5 代理转发）
3. 连接可以分组、收藏、复制、编辑、删除和排序。✅ 已打通（MetaStore v2 + IPC + 侧边栏 UI）
4. 连接失败时显示可操作的诊断信息，支持重试。✅ 已打通（分阶段诊断 + Degraded 状态保留与重试恢复）
5. PROD 只读、WriteCapability、Keyring 和 generation 机制保持不变。✅ 已验证（重连/修改强制递增 generation 并复锁）

#### P0-B 对象树 v2（首轮已实现 — 待在线 PG/MySQL 实库复测）

验收标准：

1. 左侧能按 Schema 展示 Tables、Views、Indexes、Triggers、Functions / Procedures。✅ 已打通（SQLite 实测；PG/MySQL 已实现驱动 SQL 待实库复测）
2. 对象按需加载，刷新单个对象不会刷新整个连接。✅ 已打通（`schema_list_objects` + `schema_object_detail` + 原地补丁）
3. 对象搜索覆盖名称、列名和类型。✅ 已打通（含对象类型关键词与匹配原因提示）
4. 每种对象都有打开、复制 DDL、刷新和删除前安全确认。✅ 已打通（名称二次确认 + Rust SqlGuard + PROD WriteCapability + AEAD 审计）
5. Schema Snapshot、Schema Diff、ER 图共用同一对象模型。✅ 已打通（`SchemaSnapshot` + `objectDiffs`）

#### P0-C SQL 控制台 v2（首轮已实现 — 待在线 PG/MySQL 实库复测）

验收标准：

1. 使用 CodeMirror 6 或 Monaco，支持行号、补全、格式化、查找替换和诊断。✅ 已打通（CodeMirror 6 + Schema 感知别名补全 + 格式化 + 查找替换 + Rust `sql_analyze` 实时诊断）
2. 只读多语句可以执行，每条语句显示独立结果 Tab。✅ 已打通（Rust `sql_analyze` 分句校验 + `query_v1_start` 流式背压顺序执行 + 独立结果 Tab 与整批取消）
3. 写语句仍然单条执行，并通过 Rust SQL Guard。✅ 已验证（含写/DDL 的多语句严格阻断；单条写语句经 `DefaultSqlGuard` + PROD `WriteCapability` + 高危确认 + AEAD 审计）
4. 支持 Auto-commit、Commit、Rollback、取消和连接状态提示。✅ 已打通（`SqlTransactionManager` + `sql_tx_*` + Savepoint + 撤销/关闭自动回滚）
5. 查询结果可以直接导出。✅ 已打通（`ExportRequest.sql` + Rust `DefaultSqlGuard` + `MaskingPolicy` + `ScopedExportPath` 原子导出）

#### P0-D DataGrid v2（首轮已实现 — 待在线 PG/MySQL 实库复测）

验收标准：

1. 支持多列过滤、排序、列配置和服务端下推。✅ 已打通（多条件 AND/OR 过滤、列隐藏/重排/冻结/调宽、`grid_table_count` 精确总数与页码跳转）
2. 支持多单元格复制、粘贴、批量编辑和类型校验。✅ 已打通（TSV/CSV/JSON/Markdown/SQL 多格式复制、Ctrl+V 多单元粘贴、选区批量填充与 `validateTypedCellInput` 校验）
3. 支持 FK Peek & Jump。✅ 已打通（Rust `grid_fk_peek` + `MaskAction::ForeignKeyPeek` 脱敏预览 + 一键跳转目标表定位）
4. 支持 JSON、BLOB、时间、枚举、布尔等常见类型的合理编辑方式。✅ 已打通（JSON 弹窗、Rust `grid_read_blob` 按需检查器、布尔/ENUM/日期/表单视图编辑）
5. 所有复制、编辑、外键跳转和导出都经过同一 MaskingPolicy。✅ 已验证（前端仅持有脱敏投影，Rust 侧对查询/FK Peek/BLOB/导出统一强制 `DefaultMaskingPolicy`）

#### P0-E Schema Designer v2（首轮已实现 — 待在线 PG/MySQL 实库复测）

验收标准：

1. 能编辑列、索引、唯一约束、Check、复合主键和外键。✅ 已打通（5 分区设计器 + 列注释/表选项 + 级联外键）
2. 执行前生成方言正确的 DDL 迁移计划。✅ 已打通（SQLite / PG / MySQL 三引擎规划器 + 变更前后对象级 `diffSummary`）
3. 破坏性变更必须二次确认。✅ 已验证（DROP 默认注释保护；勾选允许 DROP 后强制输入准确表名并在 Rust 复核）
4. 计划绑定 connection、generation、schema hash 和 TTL。✅ 已验证（`DdlPlanStore` + `MigrationPlan.{connId, generation, schemaHash, ttlSeconds, expiresAtEpochMs}` + 写入锁内 TOCTOU 复检）
5. 失败时保留计划、审计记录和明确的恢复建议。✅ 已验证（`verify_retained` 仅在 COMMIT 后消费计划，失败回滚时保留计划、写 `failed` AEAD 审计并返回 `recoverySteps`）

### P1：生产效率（核心运维与迁移能力均已完成 — 待在线 PG/MySQL 实库复测）

- ✅ 备份 / 恢复（`backup_start` / `restore_preview` / `restore_execute`：三引擎真流式原子 SQL 逻辑备份 + 脱敏保护 + SQL Guard 预检 + 单事务原子恢复与回滚）；
- ✅ 表到表和连接到连接迁移 + 数据同步和数据 Diff（`data_diff_preview` / `data_sync_execute`：无损 `ValueEnvelopeV2` 差异比对、可视化源列→目标列映射编辑器、`MigrateAppend` / `UpsertSync` / `FullMirror` 原子事务同步、PROD 源/目标 `WriteCapability` 与破坏性表名确认）；
- ✅ Activity Monitor & Lock / Long Transaction 诊断（`activity_snapshot` / `activity_cancel_session`：本地查询流/传输任务/未提交事务 + SQLite PRAGMA 遥测 + PG `pg_stat_activity` & `pg_blocking_pids` / MySQL `processlist` + 安全取消）；
- ✅ Audit Viewer & 合规报告导出（`audit_list` / `audit_detail` / `audit_export`：筛选检索 + ChaCha20-Poly1305 AEAD 防篡改验签 + 脱敏前后载荷预览 + 原子 CSV/JSON 合规报告导出）；
- ✅ PII 规则管理（`pii_rule_list` / `pii_rule_save` / `pii_rule_delete`：持久化至 `rivet_meta.db::pii_rules` 并实时同步到 `DefaultMaskingPolicy`）；
- ✅ 查询文件夹、Pin、搜索（侧边栏折叠文件夹树 + 置顶 + 实时搜索，持久化至 `saved_queries`）；
- ✅ 工作区标签恢复（无敏感数据的轻量级标签页持久化与启动恢复）；
- ⏳ 待续做：已保存查询多版本历史与团队共享、在线 PG/MySQL 容器全量回归。

### P2：生态扩展

- SQL Server、MariaDB、DuckDB、ClickHouse；
- 插件和自定义驱动；
- 数据生成器；
- 数据字典和对象注释；
- 轻量图表和结果集可视化；
- 云数据库连接助手。

## 4. 工程约束

1. Rust 是所有安全判断、凭证、脱敏、文件访问、写授权和审计的最终裁决层。
2. 前端只能表达状态，不能替代 SQL Guard、MaskingPolicy、CapabilityStore。
3. 不得把 BIGINT、DECIMAL、BLOB、JSON、TIMESTAMPTZ 转成不安全的 JavaScript Number。
4. 导入导出必须继续使用 Scoped FS、临时文件、原子替换和可取消任务。
5. 新增 IPC 必须同时更新 Rust DTO、TypeScript DTO、Capability / Permission、错误码和测试。
6. 每个功能切片都要有真实的用户流程，不接受只有按钮和假数据的 UI。
7. 在 P0 完成前，不优先扩展更多 AI 模式或更多数据库驱动。

## 5. 推荐实施顺序

```text
P0-A 连接向导
  → P0-B 对象树
  → P0-C SQL 控制台
  → P0-D DataGrid
  → P0-E Schema Designer
  → P1 备份 / 监控 / 审计 / 协作
  → P2 更多驱动和插件
```

每个阶段都要完成：

1. 产品流程；
2. Rust / TypeScript 契约；
3. 后端实现；
4. 前端实现；
5. 单元测试和集成测试；
6. 用户可操作的错误提示；
7. 文档和发布说明更新。

## 6. 可直接交给“反重力”的提示词

```text
你现在是 Rivet DB 的主程和产品工程师。请直接在当前仓库中完成开发，不要只给建议或伪造完成状态。

第一步先阅读：
- docs/plan/navicat-gap-remediation-plan.md
- docs/prd/rivet-prd-v1.3.md
- docs/architecture/system-architecture.md
- docs/release-v1.0.md

目标：
把 Rivet 从“安全内核和功能模块齐全的阶段性版本”推进到可以完成日常数据库工作的桌面客户端。请优先补齐连接、对象树、SQL 控制台、DataGrid、Schema Designer 这五个 P0 闭环，再做备份、监控、审计和协作。

必须遵守：
1. 先检查当前实现，不要把 PRD 中的计划当成已经完成。
2. 不要只做 UI 假按钮。每个功能都要打通 React/TypeScript → Tauri IPC → Rust → 驱动 → 数据库。
3. Rust 是 SQL Guard、WriteCapability、MaskingPolicy、Keyring、Scoped FS 和审计的最终裁决层。
4. 不得把安全判断、凭证保存、PII 脱敏或任意文件访问放到前端。
5. 保留现有 ValueEnvelope、流式背压、generation、乐观锁和任务取消语义。
6. 不得用 JavaScript Number 处理 BIGINT、UNSIGNED BIGINT 或高精度 DECIMAL。
7. 所有新增 IPC 都必须同步更新 Rust DTO、TypeScript DTO、Capability / Permission、错误码、测试和文档。
8. 不要为了追求功能数量而破坏 SQLite、PostgreSQL、MySQL 的方言差异。
9. 在 P0 完成前，不要优先增加更多 AI 模式或更多数据库驱动。
10. 发现当前 PRD、文档和实现不一致时，更新文档并说明实际状态。

执行方式：
- 按 P0-A → P0-B → P0-C → P0-D → P0-E 顺序推进。
- 每次先选一个可以完整交付的切片，完成后再继续下一个，不要留下半成品。
- 每个切片都要包含：数据模型、IPC、后端、前端、错误处理、测试、文档。
- 如果某一项暂时无法真实打通，必须明确写出阻塞原因，不能用 mock 冒充完成。
- 优先复用已有模块和安全基础，不要无必要地重写成熟代码。

第一轮优先完成 P0-A：
1. 连接请求和元数据增加 group、favorite、SSH、TLS 证书引用、代理配置所需字段。
2. 新建连接 UI 增加分组、收藏、SSH Tunnel、TLS 证书和 SQLite 文件选择入口。
3. Rust 侧安全保存凭证，secret 只能进 OS Keyring，元数据库只保存 credential_ref。
4. 连接测试、失败诊断、重试、连接状态和恢复流程要真实可用。
5. 不能破坏 PROD 默认只读和临时解锁。

完成第一轮后：
- 运行 cargo test --locked；
- 运行 pnpm exec tsc --noEmit；
- 运行 pnpm test；
- 运行 pnpm build；
- 运行 git diff --check；
- 更新 docs/release-v1.0.md 或相关文档中的实际完成状态。

最终汇报必须包含：
1. 已完成的用户流程；
2. 修改的文件；
3. 测试命令和结果；
4. 尚未完成的缺口；
5. 下一轮最值得做的切片。
```

