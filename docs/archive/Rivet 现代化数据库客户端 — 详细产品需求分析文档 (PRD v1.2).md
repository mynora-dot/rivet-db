# Rivet 现代化数据库客户端 — 详细产品需求分析文档 (PRD v1.2)

> **版本**：v1.2（AI 副驾与工程深度补全版） | **更新日期**：2026-12-24 | **目标平台**：macOS（Apple Silicon / Intel）+ Windows（x64） | **技术栈**：Tauri 2 + Rust + React/TS/Tailwind | **发布模式**：GitHub 开源免费项目

## 版本变更记录（v1.1 -> v1.2）

- **新增 4.8 AI 智能副驾与隐私安全边界**：确立 BYOK（自带密钥）+ 本地模型优先（Ollama / LM Studio）+ 默认 Schema-Only（零业务行数据出端）架构，定义 SQL 内联生成（`Mod+I`）、报错一键诊断、EXPLAIN AI 索引优化、自然语言转 `WHERE` 过滤、DDL 结构评审五大低侵入触点。
- **强化 4.1 生产安全护栏与连接体验**：新增连接 URI（`mysql://` / `postgres://` / `redis://`）一键解析、生产环境 PII 敏感字段自动脱敏掩码（Data Masking），以及临时解锁期间写操作快照审计与逆向回滚 SQL 生成。
- **补齐 4.3 / 4.4 / 4.5 桌面高频工程体验**：新增数据网格外键穿透预览（FK Peek & Jump）、桌面级右键上下文菜单、列显隐与分页控件；补齐 SQL 控制台慢查询中途取消（Cancel）与多语句结果集；表结构设计器支持从零「新建表」。
- **深化 4.6 / 4.7 工程差异化模块**：细化 CSV/JSON 导入向导（列映射与冲突策略）、Redis 专属命名空间树/数据结构编辑器与内置 CLI、跨环境 Schema Diff 与增量迁移 SQL 生成。
- **同步 12 / 13 / 14 架构契约**：扩展 Rust 侧 `ai/` 模块、IPC Commands、`rivet_meta.db` 本地元信息表与四层生产安全护栏规则。

---

# 1. 产品背景与核心定位

## 1.1 为什么要做？（现有工具的核心痛点）

目前市面上主流数据库客户端各自存在明显短板，导致现代开发者在日常使用中经常在多个工具间反复切换：

* **Navicat Premium**：功能全面、表结构设计和导入导出成熟，但商业授权价格昂贵，UI 设计偏传统桌面软件风格（工具栏图标堆砌、弹窗层级繁杂、缺乏现代键盘流与命令面板体验）。
* **DBeaver**：开源且支持的数据库极多，但基于 Eclipse/Java 技术栈，冷启动慢、内存占用高、界面视觉割裂且交互细节粗糙。
* **JetBrains DataGrip**：SQL 补全与重构能力顶尖，但定位偏向重型 IDE，轻量查看数据、快速切库和日常改表时显得过于笨重。
* **TablePlus**：界面现代美观、启动极快，但免费版限制较多，高级工程能力（如可视化 ER 图、跨环境 Schema Diff、AI 索引调优、复杂导入导出）相对薄弱，且 Windows 端体验不如 macOS 端一致。

## 1.2 我们到底要做什么？（产品愿景与定位）

Rivet 是一款面向现代后端与全栈开发者的轻量、高颜值、安全优先的跨平台开源桌面数据库客户端。  
**核心产品公式**：TablePlus 的现代原生质感 + Navicat 的高频工程实用度 + Linear/Raycast 式的键盘效率流 + 隐私优先的克制 AI 副驾。

## 1.3 目标用户与核心使用场景

* **核心用户画像**：日常同时操作 MySQL、PostgreSQL、Redis、SQLite 等多种数据库的后端工程师、全栈开发者、独立开发者及中小型研发团队。
* **六大高频场景**：
  1. **日常开发联调**：快速连接本地/测试库，浏览表数据、外键穿透排查关联记录、行内修改测试数据、查看格式化 JSON 字段、执行联表 SQL 验证逻辑。
  2. **线上故障排查与只读审计**：安全连接生产环境（PROD），在只读锁 + PII 敏感字段脱敏掩码 + 高危 SQL 拦截 + 写快照回滚护栏下排查异常订单与账户状态。
  3. **表结构设计与跨环境迁移**：可视化新建或改表、AI 审查 DDL 风险、跨环境（DEV vs PROD）一键对比 Schema Diff 并生成增量迁移 SQL。
  4. **SQL 编写与性能调优**：`Mod+I` 内联自然语言生成/方言改写 SQL、查看可视化 EXPLAIN 执行计划并获取 AI 索引调优建议、复用保存的排障脚本。
  5. **Redis 缓存排查**：在同一客户端内直接按命名空间树浏览 String/Hash/List/Set/ZSet 键值、调整 TTL 并执行 CLI 命令。
  6. **数据导入导出与快速备份**：将查询结果或整表导出为 CSV/JSON/SQL，或通过向导批量导入测试数据。

## 1.4 明确的非目标边界（MVP 阶段坚决不做）

为防止范围失控、确保单人或小团队能高效落地，以下内容明确排除在首期范围之外：

* 不做重型 BI 商业智能仪表盘与复杂图表大屏。
* 不做定时 ETL 数据管道调度平台。
* 不做数据库服务器底层集群运维监控（如主从复制拓扑管理、慢日志 Agent 采集）。
* 不做强绑云端账号或默认上传业务行数据的黑盒 AI 聊天机器人。
* 首期不做冷门或商业闭源数据库（Oracle、DB2、SQL Server、Informix 等）。

---

# 2. 竞品能力矩阵与差异化策略

| 评估维度 | Rivet（目标定位） | Navicat Premium | TablePlus | DataGrip | DBeaver |
| :---- | :---- | :---- | :---- | :---- | :---- |
| **核心定位** | 现代轻量安全工作台 | 传统全能商业套件 | 轻量原生现代客户端 | 重型 SQL IDE | 开源全引擎工具箱 |
| **UI/UX 现代感** | 极高（中性极简、双主题、Mod+K/Mod+I 键盘流） | 偏传统（工具栏繁杂） | 极高（macOS 原生强） | 偏 IDE 风格 | 较弱（Eclipse 风格） |
| **启动与内存** | 快启动、低内存（目标 < 1.5s） | 中等 | 极快 | 较慢、内存高 | 慢、内存高 |
| **生产安全护栏** | 四层内置（暂存预览 + 只读锁 + PII 脱敏 + 回滚快照） | 无暂存区，直接落库为主 | 支持暂存预览 | 支持手动事务 | 支持手动提交 |
| **AI 副驾与隐私** | BYOK + 本地 Ollama + 默认零业务数据出端 + 强制过护栏 | 商业插件绑定 | 无内置深度 AI | JetBrains AI 付费订阅 | 商业版 AI |
| **表结构 / ER / Diff** | 可视化设计 + 实时 DDL + 拖拽 ER + 跨环境 Diff | 非常完善 | 基础结构编辑 | 强补全与图谱 | 较完善但交互旧 |
| **核心差异化突破口** | 极佳审美 + 四层生产安全护栏 + 隐私可控的内联 AI + 双端一致 | 老牌生态与工具 | 极致原生速度 | 深度语言服务 | 驱动覆盖面广 |

---

# 3. 数据库引擎支持规划

| 阶段 | 目标引擎 | 支持能力范围 | 业务价值 |
| :---- | :---- | :---- | :---- |
| **P0（MVP 核心）** | MySQL 8.x / MariaDB、PostgreSQL 14-17、SQLite 3 | 完整对象树、数据网格 CRUD、外键穿透、右键菜单、SQL 控制台、表结构查看与 DDL 生成 | 覆盖 80% 以上 Web 与后端开发日常刚需 |
| **P1（V1.0 正式版）** | Redis 6/7（单机/哨兵/集群） | Key 命名空间树状浏览、String/Hash/List/Set/ZSet/JSON 专属视图、TTL 实时管理、内置 CLI 控制台 | 消除后端查完 MySQL 再切独立 Redis 工具的割裂感 |
| **P2（V1.5 扩展）** | MongoDB、ClickHouse / DuckDB | 文档集合 JSON 树视图、分析型大表只读流式查询 | 覆盖文档库与轻量 OLAP 分析场景 |

---

# 4. 核心功能模块详细规格（Functional Requirements）

## 4.1 连接管理与生产安全护栏（P0）

1. **多环境连接管理与零摩擦迁移**：
   * 支持按文件夹/项目分组管理连接；每个连接支持配置环境色标：`DEV`（绿）、`STAGING`（蓝）、`PROD`（琥珀）。
   * 支持标准 TCP/IP、SSH 跳板机隧道（密码/私钥）、SSL/TLS 加密连接，以及连接测试（展示真实握手延迟与服务端版本号）。
   * **URI 一键解析**：新建连接弹窗顶部支持直接粘贴 `mysql://`、`postgres://`、`redis://` 标准连接串，自动识别引擎并填充主机、端口、用户、密码、默认库与 SSL 选项；后续支持导入 Navicat `.ncx` 配置文件。
2. **四层生产环境安全护栏（核心差异化能力）**：
   * **视觉防呆层**：`PROD` 环境顶部标题栏、左侧对象树圆点及对应标签页边缘保留克制的琥珀色状态指示，防止误把线上库当测试库操作。
   * **只读安全锁（Safe Read-Only Mode）**：`PROD` 连接默认开启，拦截所有网格写入与 `INSERT/UPDATE/DELETE/DROP/ALTER` 语句；支持「临时解锁 15 分钟」并展示实时倒计时，到期自动复锁。
   * **高危 SQL 静态检测拦截**：执行无 `WHERE` 条件的 `DELETE/UPDATE`、`TRUNCATE`、`DROP TABLE/DATABASE` 或 `ALTER TABLE DROP COLUMN` 时，强制弹出高危警示框，**要求手动输入目标表名**后才允许确认执行。
   * **敏感字段自动脱敏掩码（PII Data Masking）**：针对 `PROD` 环境自动识别或按规则配置敏感列（如 `email`、`phone`、`mobile`、`id_card`、`token`），默认掩码展示（如 `a***@acme.cn`、`138****9021`），支持单行按需临时明文查看，防止录屏/投屏排查故障时泄露用户隐私。
   * **写操作审计快照与逆向回滚 SQL**：在 `PROD` 临时解锁期间提交的每一笔网格变更或写操作，自动记录修改前快照，在审计面板支持一键生成**逆向回滚 SQL**。

## 4.2 对象资源管理器与全局命令面板（P0）

1. **常驻左侧双栏导航**：
   * 最左侧 `44px` Activity Rail：快速切换「对象资源管理器」「已保存的查询」「执行历史与审计」「ER 关系图」「Schema Diff 对比」。
   * `220–240px` 常驻侧边栏（窄窗口仅收窄，不隐藏进汉堡菜单）：展示 `连接 -> 数据库/Schema -> 表 / 视图`，表名右侧以等宽字体（`tabular-nums`）显示估算行数，悬停表行展示「表结构」快捷入口；顶部提供实时模糊过滤（支持表名与注释）与「新建表」快捷按钮。
2. **全局命令面板（`Mod+K`）**：
   * 任意界面一键唤起，支持跨连接模糊检索并直达：打开任意表数据/表结构、新建表、新建 SQL 查询、打开 ER 图 / Schema Diff、打开 AI 配置、新建连接、切换只读锁、切换深浅主题、切换 macOS/Windows 标题栏风格。

## 4.3 现代化数据网格（Data Grid，P0）

1. **高性能数据浏览与精度保证**：
   * 采用虚拟滚动与分页控制（每页 `50 / 100 / 500 / 1000` 行切换、翻页、列显示/隐藏勾选与列宽拖拽）。
   * 表头清晰展示主键（PK）/ 外键（FK）图标、字段名与数据类型缩写；`NULL` 值以低饱和斜体标签明确区分于空字符串 `""`；64 位 `BIGINT`（如 19 位雪花 ID）与高精度 `DECIMAL` 全程以字符串原样透传展示与编辑，杜绝 JS `Number` 精度丢失。
2. **快捷过滤、自然语言转 `WHERE` 与外键穿透**：
   * 顶部集成结果集即时搜索与轻量 `WHERE` 过滤条（字段 + 运算符 + 值），并支持「AI 筛选」将自然语言（如「实付超过 2000 的已完成订单」）翻译为精确条件。
   * **外键悬停/点击穿透（FK Peek & Jump）**：点击带外键约束单元格旁的关联图标，弹出轻量浮层预览目标表对应记录，并支持一键打开目标表定位到该行。
3. **安全暂存式行内编辑（Staging Mode）与桌面右键菜单**：
   * 双击单元格行内编辑，支持新增行、勾选批量删除行；所有未提交修改以柔和琥珀色边框高亮，底部居中弹出毛玻璃**待提交变更条**（预览事务 SQL / 全部撤销 / 提交变更 `Mod+S`）。
   * **桌面级右键上下文菜单**：在任意单元格右键支持「按此值快速过滤 (`WHERE col = val`)」「复制单元格」「复制选中列为 SQL `IN (...)`」「复制为 JSON / Markdown 表格」「设为 `NULL`」「克隆此行」。
4. **右侧行详情抽屉（Row Inspector）**：
   * 可开关垂直表单视图，自动格式化并语法高亮 JSON/JSONB 字段，显示 64 位 `BIGINT` 安全透传提示，支持对 `PROD` 脱敏字段单行临时明文查看。

## 4.4 SQL 控制台与智能编辑器（P0）

1. **现代代码编辑体验**：
   * 等宽字体、同步滚动行号、SQL 语法高亮、括号匹配、一键格式化与 Schema 感知自动补全。
   * 内置 `Mod+I` **内联 AI 生成/改写提示条**（详见 4.8）。
2. **灵活执行、停止查询与结果展示**：
   * 支持 `Mod+Enter` 执行当前/选中语句，默认开启可关闭的安全 `LIMIT 1000`。
   * 长耗时查询提供实时耗时计时与红色**「停止执行 (Cancel Query)」**按钮（后端发送 `KILL QUERY` / `pg_cancel_backend`）。
   * 底部结果区分为三大子标签：**结果集表格**（支持多语句多结果 tab 与一键导出）、**EXPLAIN 执行计划**（可视化展示扫描方式、命中索引、预估行数、Cost 进度条与 AI 索引优化建议）、**消息日志**；每次执行自动沉淀至左侧「执行历史」并支持一键保存脚本。

## 4.5 表结构设计器、新建表与实时 DDL（P1）

1. **可视化新建与修改结构**：
   * 支持对已有表编辑及从零**「新建表 (Create Table)」**，拆分为「字段」「索引」「外键」「DDL 预览」四个子视图。
   * 支持增删字段、修改类型、PK / 非空 / 自增、默认值与注释，管理联合索引与外键级联策略（变更实时同步至数据网格与 ER 关系图）。
2. **实时 DDL 预览与 AI 结构评审**：
   * 每次编辑实时按当前引擎方言（SQLite / MySQL / PostgreSQL）同步生成标准 DDL，支持一键复制或直接应用；内置**「AI 结构评审」**一键检查缺失主键/索引、字段溢出与外键风险。

## 4.6 数据导入导出与转储（P1）

* **导出预览与下载**：支持将单表或 SQL 查询结果实时预览并一键复制/导出为 `CSV`、`JSON`、`SQL INSERT`（保持 `BIGINT` 原始精度，支持 UTF-8 / UTF-8 BOM）。
* **CSV / JSON 导入向导**：支持拖入或粘贴 CSV/JSON 数据，自动推断列映射与字段类型，支持选择冲突策略（`INSERT` / `UPSERT` / `IGNORE`），采用分批事务写入并展示实时进度与错误行日志。
* **整库/单表转储**：一键导出 SQL Dump（仅结构 / 结构 + 数据）。

## 4.7 Redis 专属工作台、交互式 ER 图与跨环境 Schema Diff（P1–P2）

1. **Redis 专属键值工作台（P1）**：
   * 左侧按分隔符（默认 `:`）自动折叠的 **Key 命名空间树**（支持模糊筛选与一键刷新）。
   * 右侧展示 Key 类型徽章（`STRING / JSON / HASH / LIST / SET / ZSET`）、**TTL 实时倒计时与编辑/永不过期（Persist）**、不同数据结构专属编辑器（JSON 格式化高亮、Hash 字段值表、ZSet Score/Member 排序表），底部集成轻量 **Redis CLI 交互栏**。
2. **交互式 ER 关系图（P1）**：
   * 基于真实外键关系渲染实体卡片与智能避让贝塞尔曲线连线（标注 `1:1` / `N:1`），支持鼠标拖拽任意卡片实时重绘连线、悬停高亮关联子图、缩放/平移/重置布局，以及快捷跳转表数据与表结构。
3. **跨环境 Schema Diff 与增量迁移（P2）**：
   * 选择源库（如 `DEV`）与目标库（如 `PROD`），自动计算并分类高亮「缺失表」「多余表」「字段新增/类型差异/缺失」「缺失索引」。
   * 对破坏性变更（如 `DROP TABLE` / `DROP COLUMN`）以警示红标出并在生成脚本中默认注释防呆；右侧一键生成可复制或载入 SQL 控制台的**增量迁移 SQL 脚本**。

## 4.8 AI 智能副驾与隐私安全边界（P1–P2，可选 BYOK 模块）

Rivet 的 AI 设计遵循「**克制内联、隐私可控、零强制依赖、强制过护栏**」四大原则：

1. **Provider 配置与本地优先**：
   * 支持 **Ollama / LM Studio（本地离线模型，零出网）**、OpenAI、Anthropic Claude、DeepSeek、Google Gemini 及任意 OpenAI-Compatible 接口；API Key 统一由 Rust 层写入系统原生凭证库。
2. **三级隐私上下文边界（可在状态栏随时核验与切换）**：
   * **`Schema-Only`（默认推荐）**：仅向模型发送当前库相关表的 DDL 结构与索引元数据，**严格禁止发送任何一行真实业务数据**。
   * **`脱敏样例模式`**：在 Schema 基础上附加经过 PII 脱敏的少量字段枚举/样例，提升复杂过滤准确度。
   * **`纯离线关闭模式`**：彻底关闭 AI 请求并隐藏界面所有 AI 入口。
3. **五大内联 AI 场景**：
   * **SQL 内联生成 / 改写（`Mod+I`）**：在编辑器内通过自然语言生成 SQL 或进行跨方言转换，提供行级 Diff 预览与 `Accept / Reject`。
   * **报错一键诊断修复**：捕获数据库报错后结合 Schema 定位原因并生成修复版 SQL。
   * **EXPLAIN 索引调优建议**：解析扫描方式与 Cost 瓶颈，给出可执行 `CREATE INDEX` 与 SQL 改写建议。
   * **自然语言转 `WHERE` 过滤**：数据网格 `WHERE` 条支持直接输入业务语义转为精准列过滤条件。
   * **表结构 DDL 智能评审**：在提交改表前自动提示缺少主键/索引、潜在整数溢出、缺注释或危险级联删除。
4. **AI 安全铁律**：AI 绝不直接拥有数据库写执行权限；任何 AI 生成的写 SQL 必须经由人工确认并触发 Rivet 既有的只读锁与高危静态拦截弹窗。

---

# 5. UI/UX 设计规范与交互准则

* **布局原则**：内容优先，杜绝运维大盘式大卡片与冗余装饰；左侧双栏导航始终可见（窄窗口收窄不隐藏）；顶部单行标题栏克制整洁，不堆砌胶囊按钮。
* **视觉体系**：默认低饱和中性深色炭灰（`#0D0E12 / #12141A / #181B23` + `1px` 极细分割线 + 克制靛蓝 `#6366F1`）与高对比度清爽浅色主题；毛玻璃（`backdrop-filter`）**仅限**真正悬浮的层级（`Mod+K` 命令面板、模态弹窗、内联 AI 浮条、浮动待提交条），严禁多层嵌套。
* **字体与图标**：全站统一使用同一套线性 SVG 图标（Lucide），严禁混用 Emoji 或 Unicode 符号；中文界面字重限定 `400 / 500 / 600 / 700`；所有 SQL、表格数据、行数、耗时与 TTL 使用等宽字体并强制开启 `tabular-nums`。
* **核心快捷键规范**（`Mod` 在 macOS 映射为 `⌘`，Windows 映射为 `Ctrl`）：
  * **`Mod+K`**：唤起全局命令面板
  * **`Mod+I`**：在 SQL 控制台唤起内联 AI 生成/改写条
  * **`Mod+Enter`**：执行当前/选中 SQL
  * **`Mod+S`**：提交当前表格暂存变更 / 保存 SQL / 应用表结构变更
  * **`Mod+T` / `Mod+W`**：新建查询标签页 / 关闭当前标签页

---

# 6. 技术架构与选型建议

## 6.1 桌面端框架拍板

采用 **Tauri 2 + Rust + Vite / React / TypeScript / Tailwind CSS**：安装包约 10MB、冷启动 < 1.5s、低内存占用；所有数据库连接池、类型安全序列化、凭证库加密与 AI HTTP/Ollama 客户端收敛在 Rust 侧，前端专注高帧率虚拟网格与交互渲染。

## 6.2 系统分层架构

1. **表现层（Renderer UI）**：React + TS + Tailwind CSS + Zustand + CodeMirror 6 + TanStack Table/Virtual + SVG ER/Diff 视图。
2. **IPC 通信协议层**：统一类型安全的 Tauri `invoke` / `event` 通道，大结果集与导入导出采用流式分块传输。
3. **数据库引擎适配层（Engine Adapter）**：统一异步 `DatabaseDriver` Trait，分引擎实现 SQLite / MySQL / PostgreSQL / Redis 驱动与安全类型映射。
4. **安全与 AI 网关层**：Rust 侧实现系统凭证库存取（`keyring`）、SSH 隧道、SQL 词法安全校验（与前端双重校验）、PII 脱敏规则引擎、写前快照审计，以及遵循 Schema-Only 边界的本地 Ollama / BYOK AI 适配器。

---

# 7. 非功能性需求（性能、安全与可靠性）

* **性能指标**：冷启动至可交互 < 1.5s；10 万行网格虚拟滚动 >= 55fps；切换表元数据响应 < 200ms（本地缓存优先 + 后台静默刷新）。
* **稳定性与防卡死**：所有查询运行在独立异步连接上，支持随时 Cancel；超大 `BLOB/TEXT` 在网格默认截断，仅在右侧详情抽屉按需展开。
* **隐私与离线可用**：100% 本地直连数据库，无中转服务器、不强制注册登录；AI 功能默认仅传 Schema DDL 且支持纯本地 Ollama 或彻底关闭。

---

# 8. 分阶段研发路线图（Roadmap）

| 阶段 | 预计周期 | 核心交付目标 | 验收标准 |
| :---- | :---- | :---- | :---- |
| **Phase 0：底座搭建** | 1-2 周 | Tauri 2 双端脚手架、IPC 协议、SQLite/MySQL/PG 连接池与防精度丢失类型映射 | 双端编译启动无错，标题栏避让区正确，支持 `SELECT 1` 与对象树拉取 |
| **Phase 1：MVP v0.1** | 4-6 周 | 连接管理（含 URI 解析）、常驻对象树、数据网格（分页/过滤/外键穿透/右键菜单/暂存编辑/行详情）、SQL 控制台（高亮/执行/Cancel/历史）、双主题 | 开发者可完全替代现有工具完成日常查数、改数与跑 SQL |
| **Phase 2：实用安全版 v1.0** | 4-6 周 | SSH/SSL、四层生产安全护栏（只读锁 + 高危拦截 + PII 脱敏 + 回滚快照）、表结构设计器（新建/改表/实时 DDL）、CSV/JSON 导入导出、`Mod+K` 命令面板 | 可安全用于线上只读排查与受控订正，达到 GitHub 首发标准 |
| **Phase 3：差异化 v1.5** | 4-6 周 | Redis 专属键值工作台与 CLI、交互式 ER 关系图、EXPLAIN 性能解读、BYOK + Ollama 隐私 AI 副驾（`Mod+I` / AI 修复 / 索引优化 / DDL 评审） | 形成相对 TablePlus / Navicat 的鲜明代差优势 |
| **Phase 4：生态扩展 v2.0** | 持续迭代 | 跨环境 Schema Diff 与迁移脚本、Navicat `.ncx` 导入、MongoDB / ClickHouse 引擎、端到端加密配置同步 | 覆盖中小型研发团队协作与多引擎进阶需求 |

---

# 9. 主要技术风险与应对策略

1. **64 位 `BIGINT` 与 `DECIMAL` 精度丢失**：Rust 驱动层统一以带类型标签的字符串结构透传前端，禁止前端转换为 JS `Number` 参与展示、排序或编辑提交（排序使用 `BigInt` 比较）。
2. **AI 隐私泄露顾虑**：在 Rust 侧强制实施上下文构造器，当模式为 `Schema-Only` 时从代码路径上阻断任何表行数据进入 Prompt，并在每次生成界面透明展示「已发送 X 张表 DDL · 0 行数据」。
3. **大结果集与慢查询拖死界面**：SQL 控制台默认注入安全 `LIMIT 1000`；网格虚拟滚动；慢查询独立线程支持一键 Cancel。
4. **跨平台打包与签名**：提前规划 Apple Developer 公证与 Windows 代码签名，未签名阶段在 Release 说明提供清晰指引。

---

# 10. 已拍板核心决策清单（Decision Record）

| 决策项 | 最终结论 | 对架构与研发的直接约束 |
| :---- | :---- | :---- |
| **发布与商业模式** | GitHub 开源免费（MIT / Apache-2.0） | 内置开箱即用的 `sample_ecommerce.db` 零配置体验，无登录墙与商业功能锁 |
| **技术架构** | Tauri 2 + Rust + React/TS/Tailwind | 驱动、安全护栏、凭证存取与 AI 网关全部收敛至 Rust 后端 |
| **目标平台** | macOS + Windows 首日双端一致 | 统一 `platform.ts` 抽象 `Mod` 快捷键、原生/自绘标题栏与字体栈 |
| **AI 定位与策略** | 可选 BYOK + 本地 Ollama 优先 + Schema-Only | 默认不上传业务行数据，支持一键彻底关闭 AI；AI 写语句强制过安全护栏 |
| **安全差异化招牌** | 四层生产安全护栏 | 视觉防呆 + 只读锁（15 分钟临时解锁）+ 高危 SQL 表名确认 + PII 脱敏与回滚快照 |

---

# 11. macOS 与 Windows 双端适配规范

* **macOS 端**：原生 Overlay 标题栏，左上角固定预留 `76px` 红黄绿安全避让区；快捷键显示 `⌘K` / `⌘I` / `⌘⏎` / `⌘S`。
* **Windows 端**：无边框自定义标题栏，最右侧绘制 Windows 11 风格最小化/最大化/关闭按钮（关闭悬停警示红）；快捷键自动切换为 `Ctrl+K` / `Ctrl+I` / `Ctrl+Enter` / `Ctrl+S`。
* **WebView 与字体栈**：兼容 WKWebView 与 WebView2，自定义滚动条同时声明 `::-webkit-scrollbar` 与 `scrollbar-width`；正文使用 `Inter, -apple-system, "PingFang SC", "Microsoft YaHei UI", sans-serif`，代码与网格使用 `"JetBrains Mono", "SF Mono", "Cascadia Code", Consolas, monospace`。

---

# 12. 推荐工程目录结构与核心 IPC 契约

## 12.1 目录结构

```
rivet-db/
  ├── src/                                  # React + TypeScript + Tailwind 前端
  │   ├── components/
  │   │   ├── layout/                       # TitleBar、ActivityRail、Sidebar、TabBar、StatusBar
  │   │   ├── grid/                         # DataGrid、ContextMenu、FkPeek、StagingBar、RowInspector、FilterBar
  │   │   ├── editor/                       # SqlEditor、InlineAiBar、ResultTabs、ExplainPanel、ExecutionLog
  │   │   ├── structure/                    # ColumnsTab、IndexesTab、ForeignKeysTab、DdlPreview、AiReviewPanel
  │   │   ├── redis/                        # RedisKeyTree、RedisValueEditor、RedisCliBar
  │   │   ├── diff/                         # SchemaDiffView、MigrationSqlPreview
  │   │   ├── er/                           # ErCanvas、TableNode、RelationEdge
  │   │   └── modals/                       # ConnectionModal、CommandPalette、DangerSqlModal、ExportModal、ImportModal、AiConfigModal
  │   ├── stores/                           # connectionsStore、tabsStore、settingsStore、aiStore、auditStore
  │   └── utils/                            # platform.ts、sqlGuard.ts、piiMask.ts
  └── src-tauri/src/
      ├── commands/                         # connection.rs、query.rs、schema.rs、export.rs、import.rs、diff.rs、ai.rs
      ├── drivers/                          # mod.rs、sqlite.rs、mysql.rs、postgres.rs、redis.rs、type_mapper.rs
      ├── security/                         # keychain.rs、ssh_tunnel.rs、sql_guard.rs、pii_mask.rs、audit.rs
      ├── ai/                               # provider.rs (Ollama/OpenAI/Claude/DeepSeek/Gemini)、schema_context.rs
      └── storage/                          # app_db.rs (rivet_meta.db)
```

## 12.2 新增与核心 Tauri IPC Commands 清单

| Command 名称 | 入参摘要 | 返回值摘要 | 安全/性能说明 |
| :---- | :---- | :---- | :---- |
| `conn_parse_uri` | `uri: String` | `ConnectionDraftDTO` | 本地纯解析，不发起网络请求 |
| `conn_test` / `conn_save` | 连接 DTO + 密码 | `PingInfo` / `ConnectionMeta` | 密码写入系统原生凭证库 |
| `query_execute` / `query_cancel` | `query_id, sql, limit, readonly` | `QueryResult` / `bool` | Rust 侧复检只读锁，支持随时中断 |
| `grid_commit` | `db, table, Vec<RowChange>` | `CommitResult + SnapshotId` | 单事务执行，PROD 自动记录写前审计快照 |
| `audit_generate_rollback` | `snapshot_id` | `String (Rollback SQL)` | 根据变更前快照生成逆向补偿 SQL |
| `import_stream` / `export_stream` | 文件路径/格式/映射/冲突策略 | `TaskId` | 流式分批事务处理，Event 推送进度 |
| `schema_diff` | `source_conn, target_conn` | `SchemaDiffReport + MigrationSQL` | 只读拉取双库元数据，危险 DROP 默认注释 |
| `ai_generate_sql` | `conn_id, prompt, current_sql, privacy_mode` | `SqlDiffProposal` | 严格按 `privacy_mode` 构造上下文，不自动执行 |
| `ai_explain_optimize` | `conn_id, sql, explain_plan` | `Vec<IndexRecommendation>` | 仅传 SQL、执行计划与索引定义 |
| `ai_review_ddl` | `engine, ddl_sql` | `Vec<SchemaReviewFinding>` | 静态规则 + 模型联合检查 DDL 隐患 |

---

# 13. 本地元信息 SQLite Schema 设计（`rivet_meta.db`）

除既有 4 张核心表（`connections`、`saved_queries`、`query_history`、`er_layouts`）外，v1.2 新增 2 张表：

1. **`ai_providers`**：`id (TEXT PK)`、`provider_type (ollama/openai/claude/deepseek/gemini/custom)`、`base_url`、`model_name`、`privacy_mode (schema_only/masked_sample/disabled)`、`keyring_key`（本地 Ollama 为空）、`is_active (INT)`、`updated_at`。
2. **`audit_snapshots`**：`id (TEXT PK)`、`connection_id`、`env`、`table_name`、`action_type (grid_commit/sql_write)`、`executed_sql`、`before_rows_json`、`rollback_sql`、`created_at`。

---

# 14. 四层生产安全护栏规则引擎汇总

1. **视觉防呆层**：`PROD` 顶部 2px 琥珀警示条 + 面包屑/标签页琥珀标识。
2. **只读锁与临时解锁层**：`PROD` 默认锁定一切写操作；「临时解锁 15 分钟」带状态栏实时倒计时，支持随时一键复锁。
3. **高危 SQL 静态检测层**：对 `DROP`、`TRUNCATE`、无 `WHERE` 的 `DELETE/UPDATE`、`ALTER DROP COLUMN` 强制弹窗并校验用户输入目标表名。
4. **隐私脱敏与回滚兜底层**：`PROD` 敏感列（Email/Phone/Token）默认自动掩码，单行按需明文；每次解锁写入自动留存审计快照并支持一键生成逆向回滚 SQL。
