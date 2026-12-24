# **Rivet 现代化数据库客户端 — 详细产品需求分析文档 (PRD v1.1)**

## 版本：v1.1（架构拍板与双端定稿版） \| 更新日期：2026-12-24 \| 目标平台：macOS（Apple Silicon / Intel）+ Windows（x64） \| 技术栈：Tauri 2 \+ Rust \+ React/TS/Tailwind \| 发布模式：GitHub 开源免费项目

# **1\. 产品背景与核心定位**

## **1.1 为什么要做？（现有工具的核心痛点）**

目前市面上主流数据库客户端各自存在明显短板，导致现代开发者在日常使用中经常在多个工具间反复切换：

* **Navicat Premium**：功能全面、表结构设计和导入导出成熟，但商业授权价格昂贵，UI 设计偏传统桌面软件风格（工具栏图标堆砌、弹窗层级繁杂、缺乏现代键盘流与命令面板体验）。  
* **DBeaver**：开源且支持的数据库极多，但基于 Eclipse/Java 技术栈，冷启动慢、内存占用高、界面视觉割裂且交互细节粗糙。  
* **JetBrains DataGrip**：SQL 补全与重构能力顶尖，但定位偏向重型 IDE，轻量查看数据、快速切库和日常改表时显得过于笨重。  
* **TablePlus**：界面现代美观、启动极快，但免费版限制较多，高级工程能力（如可视化 ER 图、结构对比、复杂导入导出）相对薄弱，且 Windows/Linux 端体验不如 macOS 端一致。

## **1.2 我们到底要做什么？（产品愿景与定位）**

Rivet 是一款面向现代后端与全栈开发者的轻量、高颜值、安全优先的跨平台桌面数据库客户端。  
**核心产品公式**：TablePlus 的现代原生质感 \+ Navicat 的高频工程实用度 \+ Linear/Raycast 式的键盘效率流。

## **1.3 目标用户与核心使用场景**

* **核心用户画像**：日常同时操作 MySQL、PostgreSQL、Redis、SQLite 等多种数据库的后端工程师、全栈开发者、独立开发者及中小型研发团队。  
* **五大高频场景**：  
  1. **日常开发联调**：快速连接本地/测试库，浏览表数据、行内修改测试数据、查看 JSON 字段、执行联表 SQL 验证逻辑。  
  2. **线上故障排查与只读审计**：安全连接生产环境（PROD），在防误操作护栏保护下检索日志、排查异常订单与账户状态。  
  3. **表结构设计与迭代**：可视化增删改字段、索引与外键，自动生成可控的 DDL 脚本用于评审或迁移。  
  4. **SQL 编写与性能调优**：编写复杂聚合查询、查看可视化 EXPLAIN 执行计划、复用保存的常用排障脚本。  
  5. **数据导入导出与快速备份**：将查询结果或整表导出为 CSV/JSON/SQL，或将外部数据快速导入测试库。

## **1.4 明确的非目标边界（MVP 阶段坚决不做）**

为防止范围失控、确保单人或小团队能高效落地，以下内容明确排除在首期范围之外：

* 不做重型 BI 商业智能仪表盘与复杂图表大屏。  
* 不做定时 ETL 数据管道调度平台。  
* 不做数据库服务器底层集群运维监控（如主从复制拓扑管理、慢日志 Agent 采集）。  
* 首期不做冷门或商业闭源数据库（Oracle、DB2、SQL Server、Informix 等）。

# **2\. 竞品能力矩阵与差异化策略**

| 评估维度 | Rivet（目标定位） | Navicat Premium | TablePlus | DataGrip | DBeaver |
| :---- | :---- | :---- | :---- | :---- | :---- |
| **核心定位** | 现代轻量全能工作台 | 传统全能商业套件 | 轻量原生现代客户端 | 重型 SQL IDE | 开源全引擎工具箱 |
| **UI/UX 现代感** | 极高（中性极简、双主题、Cmd+K 键盘流） | 偏传统（工具栏繁杂） | 极高（macOS 原生强） | 偏 IDE 风格 | 较弱（Eclipse 风格） |
| **启动与内存** | 快启动、低内存（目标 \< 1.5s） | 中等 | 极快 | 较慢、内存高 | 慢、内存高 |
| **暂存变更与安全护栏** | 内置（暂存 SQL 预览 \+ PROD 强拦截） | 无暂存区，直接落库为主 | 支持变更暂存与预览 | 支持手动事务模式 | 支持手动提交 |
| **表结构与 ER 能力** | 可视化设计 \+ 实时 DDL Diff \+ 拖拽 ER | 非常完善 | 基础结构编辑 | 强代码补全与图谱 | 较完善但交互旧 |
| **核心差异化突破口** | 极佳审美 \+ 生产安全护栏 \+ 低门槛跨平台一致体验 | 老牌生态与丰富工具 | 极致原生速度 | JetBrains 深度补全 | 免费且驱动极全 |

# **3\. 数据库引擎支持规划**

| 阶段 | 目标引擎 | 支持能力范围 | 业务价值 |
| :---- | :---- | :---- | :---- |
| **P0（MVP 核心）** | MySQL 8.x / MariaDB、PostgreSQL 14-17、SQLite 3 | 完整对象树、数据网格 CRUD、SQL 控制台、表结构查看与 DDL 生成 | 覆盖 80% 以上 Web 与后端开发日常刚需 |
| **P1（V1.0 正式版）** | Redis 6/7（单机/哨兵/集群） | Key 命名空间树状浏览、String/Hash/List/Set/ZSet/JSON 专属视图、TTL 管理、CLI 控制台 | 解决后端开发者查完 MySQL 再切 Redis 工具的割裂感 |
| **P2（V1.5 扩展）** | MongoDB、ClickHouse / DuckDB | 文档集合 JSON 树视图、分析型大表只读流式查询 | 覆盖文档库与轻量 OLAP 分析场景 |

# **4\. 核心功能模块详细规格（Functional Requirements）**

## **4.1 连接管理与生产安全护栏（P0）**

1. **多环境连接管理**：  
   * 支持按文件夹/项目分组管理连接；每个连接支持配置环境色标：DEV（绿）、STAGING（蓝）、PROD（琥珀/红）。  
   * 支持标准 TCP/IP、SSH 跳板机隧道（密码/私钥）、SSL/TLS 加密连接，以及连接测试（展示真实握手延迟与服务端版本号）。  
   * 支持导入主流连接 URI（如 mysql://、postgres://），后续版本支持一键解析导入 Navicat .ncx 连接配置文件。  
2. **生产环境安全护栏（核心差异化能力）**：  
   * 连接级别支持开启只读安全模式（Safe Read-Only Mode）：开启后拦截所有写操作（INSERT/UPDATE/DELETE/DROP/ALTER），如需写入须临时解锁。  
   * 高危 SQL 静态检测与拦截：在 SQL 控制台执行无 WHERE 条件的 DELETE/UPDATE、TRUNCATE、DROP TABLE/DATABASE 时，弹出清晰的高亮风险确认框，要求输入表名或二次确认。  
   * PROD 环境顶部标题栏与标签页边缘保留克制的琥珀色状态指示点，避免开发者把线上库误当测试库操作。

## **4.2 对象资源管理器与全局命令面板（P0）**

1. **常驻左侧双栏导航**：  
   * 最左侧 44px 窄功能条（Activity Rail）：快速切换对象资源管理器、已保存的查询、执行历史、ER 关系图。  
   * 240px 常驻对象树：展示 连接 \-\> 数据库/Schema \-\> 表 / 视图 / 函数 / 触发器，表名右侧以等宽字体显示估算行数；顶部提供实时本地过滤输入框（支持模糊匹配表名与注释）。  
2. **全局命令面板（Cmd+K / Ctrl+K）**：  
   * 任意界面一键唤起，支持跨表快速打开数据视图或表结构、新建 SQL 控制台、切换连接、切换深浅主题、执行常用命令，减少鼠标寻路。

## **4.3 现代化数据网格（Data Grid，P0）**

1. **高性能数据浏览**：  
   * 采用虚拟滚动（Virtual Scrolling），支持单页流畅渲染上万行数据不掉帧；默认分页（每页 100/500/1000 行）并支持跳转与快速刷新。  
   * 表头清晰展示字段名、数据类型缩写、主键（PK）/ 外键（FK）图标；NULL 值以低饱和斜体区分于空字符串；支持列宽拖拽、列排序、隐藏/显示列。  
2. **快捷过滤与条件构造**：  
   * 顶部集成当前结果集即时搜索与服务端 WHERE 条件过滤条（支持字段 \+ 运算符 \+ 值的快捷拼装或直接输入 SQL WHERE 片段）。  
3. **安全暂存式行内编辑（Staging Mode）**：  
   * 双击任意单元格即可行内编辑；支持新增行、勾选批量删除行、复制为 CSV/JSON/INSERT 语句。  
   * 所有未提交的修改仅保留在前端暂存区，修改过的单元格以柔和琥珀色边框高亮，底部弹出毛玻璃待提交变更条，显示变更条数并提供预览 SQL、全部撤销、提交变更 (Cmd+S) 三个按钮，彻底避免误点即落库的风险。  
4. **右侧行详情抽屉（Row Inspector）**：  
   * 选中任意行时，右侧可展开垂直表单视图，专门优化长文本、JSON（自动格式化与语法高亮）、UUID、时间戳与枚举值的查看与编辑体验。

## **4.4 SQL 控制台与智能编辑器（P0）**

1. **现代代码编辑体验**：  
   * 基于 CodeMirror 6 或 Monaco Editor，提供 SQL 语法高亮、行号、括号匹配、多光标编辑、SQL 一键格式化。  
   * Schema 感知自动补全：输入 SELECT \* FROM 或表别名时，基于本地缓存的元数据自动提示表名与字段名（含字段类型与注释）。  
2. **灵活执行与结果展示**：  
   * 支持 Cmd+Enter 运行当前光标所在语句 / 选中语句 / 全部脚本；长耗时查询提供停止执行（Cancel Query）按钮，后端主动发送 KILL QUERY / pg\_cancel\_backend。  
   * 底部结果区分为三大子标签：结果集表格（支持多语句多结果 tab）、EXPLAIN 执行计划（将原生 EXPLAIN 输出解析为易读的扫描方式、索引命中、预估行数与成本卡片）、消息日志（记录时间戳、影响行数与耗时）。  
3. **查询资产沉淀**：  
   * 支持保存常用 SQL 脚本（按连接或全局归类）、自动记录本地执行历史（支持按关键字检索并一键载入新标签页）。

## **4.5 表结构设计器与 DDL 同步（P1）**

1. **可视化结构编辑**：  
   * 拆分为字段、索引、外键、表选项、DDL 预览五个子视图。  
   * 支持可视化增删字段、修改数据类型、勾选 PK/Not Null/Auto Increment、编辑默认值与注释；支持管理联合索引与外键级联策略。  
2. **透明的 DDL Diff 预览**：  
   * 每次结构修改均实时生成标准 CREATE TABLE 或 ALTER TABLE SQL；点击保存时展示完整 DDL 变更清单，支持一键复制给 DBA 评审或直接执行。

## **4.6 数据导入导出与转储（P1）**

* **导出能力**：支持将单表或 SQL 查询结果导出为 CSV、JSON、SQL INSERT 语句、Excel（.xlsx），支持自定义编码（UTF-8 / UTF-8 BOM）与分隔符。  
* **导入向导**：支持拖入 CSV/JSON 文件，自动推断列映射与类型，采用流式分批事务写入（Batch Insert），展示实时进度条与错误行日志。  
* **结构/数据转储**：支持一键导出整库或选中表的 SQL Dump 脚本（仅结构 / 结构+数据）。

## **4.7 可视化 ER 关系图与 Schema Diff（P1-P2）**

* **交互式 ER 关系图**：自动读取数据库外键关系生成实体卡片与贝塞尔关联连线（标注 1:1 / 1:N），支持手动拖拽排版、缩放、按表筛选以及导出高清 PNG/SVG；针对无物理外键的互联网库，支持通过字段命名规则（如 user\_id \-\> users.id）或手动连线补充逻辑关系。  
* **跨环境 Schema Diff（V1.2）**：选择源库（DEV）与目标库（PROD），高亮展示缺失表、字段类型差异与索引差异，并一键生成安全的增量迁移 SQL。

# **5\. UI/UX 设计规范与交互准则**

* **布局原则**：内容优先，消除冗余的运维大盘卡片与无意义装饰；左侧对象树始终保持可见（窄窗口下仅收窄宽度，不隐藏进汉堡菜单）；避免顶部工具栏堆砌大量胶囊按钮。  
* **视觉体系**：默认提供低饱和中性深色主题（深炭灰层级 \#0D0E12 / \#12141A / \#181B23 \+ 1px 极细分割线 \+ 克制靛蓝强调色 \#6366F1）与清爽浅色主题；毛玻璃（Backdrop Blur）仅用于真正悬浮的层级（命令面板、模态弹窗、浮动待提交条）。  
* **字体与图标**：全站统一使用同一套线性 SVG 图标（如 Lucide），绝不混用系统 Emoji 与 SVG；中文界面字重限定 400/500/600/700；所有 SQL、表格数据、行数与耗时使用等宽字体并开启 tabular-nums 等宽数字对齐。  
* **核心快捷键规范**：  
  * **Cmd+K / Ctrl+K**：唤起全局命令面板  
  * **Cmd+T / Ctrl+T**：新建 SQL 查询标签页  
  * **Cmd+W / Ctrl+W**：关闭当前标签页  
  * **Cmd+Enter / Ctrl+Enter**：执行当前/选中 SQL  
  * **Cmd+S / Ctrl+S**：提交当前表格暂存变更或保存 SQL  
  * **Cmd+F / Ctrl+F**：聚焦当前表格快速过滤或编辑器查找

# **6\. 技术架构与选型建议**

## **6.1 桌面端框架对比与推荐**

| 技术方案 | 架构组成 | 核心优势 | 主要挑战 | 适用判断 |
| :---- | :---- | :---- | :---- | :---- |
| **方案 A：Tauri 2 \+ Rust \+ React/TS（推荐）** | Rust 后端驱动 \+ 系统原生 WebView \+ Vite/React/Tailwind | 安装包极小（\~10MB）、启动极快、内存占用低、Rust sqlx/rusqlite/redis-rs 并发与安全性极佳 | Rust 侧处理复杂多数据库动态类型映射有一定开发门槛 | 最契合轻量、现代、高性能产品定位，适合作为长期主力方案 |
| **方案 B：Electron \+ Node.js \+ React/TS** | Chromium \+ Node.js \+ Vite/React/Tailwind | Node 数据库驱动生态最成熟（mysql2、pg、ioredis、better-sqlite3），全栈 TS 开发速度最快，三端渲染完全一致 | 安装包较大（80-120MB），多标签页下内存占用偏高（200-400MB） | 若追求最快 4 周内上线 MVP 且不想写 Rust 驱动层，是极稳妥的务实选择 |
| **方案 C：Flutter Desktop** | Dart \+ Skia/Impeller 自绘 | 渲染帧率高、跨平台原生一致 | 桌面端复杂 SQL 代码编辑器与超宽数据网格生态远不如 Web 技术栈成熟 | 不推荐用于重 SQL 编辑器与复杂表格类桌面工具 |

## **6.2 系统分层架构**

1. **表现层（Renderer UI）**：React \+ TypeScript \+ Tailwind CSS，状态管理（Zustand），SQL 编辑器（CodeMirror 6），数据网格（TanStack Table \+ TanStack Virtual），ER 图（SVG/React Flow）。  
2. **IPC 通信协议层**：统一的请求/响应通道（connect、disconnect、get\_schema、execute\_query、cancel\_query、commit\_changes、export\_stream），大结果集采用分块流式传输防止 IPC 序列化卡顿。  
3. **数据库引擎适配层（Engine Adapter）**：抽象统一接口 DatabaseDriver，不同引擎（MySQL / PostgreSQL / SQLite / Redis）各自实现元信息拉取、查询执行、类型格式化、EXPLAIN 解析与 DDL 生成。  
4. **本地安全存储层**：应用配置、连接元信息（不含密码）、保存的 SQL 与执行历史存储在本地 SQLite 数据库；数据库密码与 SSH 密钥口令强制调用操作系统原生凭证库（macOS Keychain / Windows Credential Manager / Linux Secret Service）加密存储，绝不明文落盘。

# **7\. 非功能性需求（性能、安全与可靠性）**

* **性能指标**：冷启动至主界面可交互 \< 1.5s（Tauri）或 \< 2.5s（Electron）；10 万行网格虚拟滚动帧率稳定 \>= 55fps；切换数据库/表元数据响应 \< 200ms（本地缓存优先 \+ 后台静默刷新）。  
* **稳定性与防卡死**：单条慢查询必须运行在独立异步连接/线程中，支持随时一键 Cancel；大字段（如 10MB BLOB/TEXT）在网格中默认截断预览，仅在右侧详情抽屉点击加载完整内容，防止界面 OOM 崩溃。  
* **隐私与离线可用**：100% 本地直连数据库，不经过任何第三方中转服务器；不强制注册登录即可完整使用核心功能。

# **8\. 分阶段研发路线图（Roadmap）**

| 阶段 | 预计周期 | 核心交付目标 | 验收标准 |
| :---- | :---- | :---- | :---- |
| **Phase 0：底座搭建** | 1-2 周 | 完成桌面端脚手架、IPC 通信、MySQL/PG 基础连接池与统一类型序列化 | 能连接本地 MySQL 与 PG 并返回 SELECT 1 与表列表 |
| **Phase 1：MVP v0.1** | 4-6 周 | 连接管理、常驻对象树、数据网格（分页/过滤/暂存行内编辑/右侧详情）、SQL 控制台（高亮/执行/结果集/历史）、双主题 | 开发者能完全用它替代现有工具完成日常查数、改数与跑 SQL |
| **Phase 2：实用版 v1.0** | 4-6 周 | SSH 隧道与 SSL、生产环境安全护栏、Schema 感知 SQL 自动补全、表结构设计器与 DDL 预览、CSV/JSON/SQL 导入导出、Cmd+K 命令面板 | 可安全用于线上只读排查与测试库日常改表，具备公开发布质量 |
| **Phase 3：差异化 v1.5** | 4-6 周 | Redis 专属视图、可视化交互式 ER 关系图、EXPLAIN 性能解读、Navicat .ncx 配置导入 | 形成相对 TablePlus/Navicat 的明确体验与功能优势 |
| **Phase 4：生态扩展 v2.0** | 持续迭代 | Schema Diff 跨环境对比、MongoDB/ClickHouse 支持、可选 BYOK AI SQL 助手、端到端加密云同步 | 覆盖团队协作与多引擎进阶需求 |

# **9\. 主要技术风险与应对策略**

1. **多数据库动态类型映射与精度丢失风险**：JavaScript Number 无法安全表示 64 位 BIGINT（超过 2^53 \- 1 会丢精度，例如雪花算法 ID）及高精度 DECIMAL。应对：后端驱动层统一将 BIGINT、DECIMAL、日期时间等以字符串形式透传到前端展示与编辑，附带原始列类型元信息。  
2. **大结果集与宽表导致界面卡顿或 OOM**：用户误执行 SELECT \* FROM 百万行大表不加 LIMIT。应对：SQL 控制台默认自动注入安全 LIMIT（如 1000 行，可手动关闭）；网格强制开启虚拟滚动并对超大列值截断预览。  
3. **SQL 自动补全与方言解析复杂度**：不同数据库 SQL 方言差异大。应对：MVP 阶段采用轻量级词法分析 \+ 本地 Schema 缓存实现表名/字段名/别名补全，不急于自研全量 SQL AST 校验器。  
4. **跨平台打包与系统签名成本**：macOS 公证（Apple Developer 账号）与 Windows 代码签名证书需要提前规划，否则用户下载时会遇到系统拦截弹窗。

# **10\. 已拍板核心决策清单（Decision Record）**

1. 

| 决策项 | 最终结论 | 决策依据 | 对架构与研发的直接约束 |
| :---- | :---- | :---- | :---- |
| **项目定位与发布模式** | 开源免费项目（发 GitHub 攒星与口碑） | 无强制登录与商业付费墙更利于社区传播 | 需内置开箱即用的 SQLite 示例库，确保用户下载后零配置体验；README 突出轻量、安全、现代 UI 三大卖点 |
| **桌面端技术架构** | Tauri 2 \+ Rust \+ Vite/React/TS/Tailwind | 体积约 10MB、启动快、内存低，避免 Electron 内存偏高劝退开发者；前端复用熟悉栈 | 后端所有连接池、驱动适配与安全凭证存储收敛至 Rust 层，前端只负责交互与渲染 |
| **目标操作系统** | macOS \+ Windows 双端首日支持 | 覆盖主流前后端开发者桌面环境 | 从 Phase 0 起统一窗口控制栏、快捷键修饰键（Mod）、WebView 样式与跨平台路径规范 |
| **MVP 数据库引擎顺序** | SQLite \-\> MySQL 8.x \-\> PostgreSQL 14-17 | SQLite 零依赖跑通底座并做内置示例库；MySQL/PG 覆盖 85% 后端刚需 | 驱动层必须通过统一 Trait 抽象，禁止在业务代码中硬编码特定数据库 SQL 方言 |
| **开源协议建议** | MIT 或 Apache-2.0（防闭源商用选 AGPL-3.0） | MIT/Apache-2.0 最利于吸引 Star 与社区 PR | 仓库初始化时需包含 LICENSE、CONTRIBUTING.md、Issue 模板与行为准则 |

# **11\. macOS 与 Windows 双端适配规范（Cross-Platform Spec）**

## **11.1 窗口框架与标题栏规范**

* **macOS 端**：使用 Tauri 原生 Overlay 模式（titleBarStyle: "Overlay"），保留系统左上角红黄绿窗口控制按钮；顶部自定义标题栏左侧固定预留 76px 安全避让区，避免品牌图标与按钮重叠。  
* **Windows 端**：禁用系统默认标题栏（decorations: false），在自定义标题栏右侧绘制符合 Windows 11 视觉风格的最小化、最大化/还原、关闭按钮（关闭按钮悬停采用柔和警示红背景）；窗口拖拽区统一标记 data-tauri-drag-region。  
* **状态同步**：监听窗口最大化/聚焦状态，在失焦时轻微降低标题栏文字对比度，贴近原生桌面体验。

## **11.2 快捷键跨平台抽象**

前端统一封装平台工具模块 platform.ts，禁止在组件中硬编码 metaKey 或 ctrlKey：

* Mod 键在 macOS 映射为 Meta（⌘），在 Windows 映射为 Control（Ctrl）。  
* 所有界面提示文案（命令面板、按钮 Tooltip、底部状态栏）根据当前 OS 动态显示，如 Cmd+K vs Ctrl+K、Cmd+Enter vs Ctrl+Enter。

## **11.3 WebView 内核与字体兼容**

* **内核差异与样式约束**：macOS 使用系统 WKWebView，Windows 使用 Edge WebView2（Chromium）。避免使用仅 Chromium 支持的非标准 CSS 属性；自定义滚动条同时兼容 ::-webkit-scrollbar 与 scrollbar-width；毛玻璃（backdrop-filter）仅应用于命令面板、弹窗与底部浮动暂存条等真实悬浮层，并做好低配硬件回退底色。  
* **跨平台字体栈**：  
  * **UI 正文**：Inter, \-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei UI", sans-serif（中文字重限定 400/500/600/700）。  
  * **SQL 与数据网格**："JetBrains Mono", "SF Mono", "Cascadia Code", Consolas, monospace（数值列统一开启 tabular-nums）。

## **11.4 本地路径、凭证与权限**

* 应用数据目录（配置、历史、保存的 SQL、内置示例库复制件）统一通过 Tauri app\_data\_dir() 解析，严禁硬编码斜杠或用户目录路径。  
* 数据库密码、SSH 跳板机密码与私钥口令统一通过 Rust keyring crate 写入系统原生凭证库（macOS Keychain / Windows Credential Manager），SQLite 中仅存 keyring\_key 引用标识。

# **12\. 推荐工程目录结构与核心技术契约**

## **12.1 仓库目录结构（Monorepo 单仓库，推荐 GitHub 仓库名为 rivet-db 以区分已有的 rivet-dev/rivet 与 rivet-lab/rivet）**

```

rivet-db/
  ├── src/                                  # React + TypeScript + Tailwind 前端
  │   ├── components/
  │   │   ├── layout/                       # TitleBar、ActivityRail、Sidebar、TabBar、StatusBar
  │   │   ├── grid/                         # DataGrid、CellEditor、StagingBar、RowInspector、FilterBar
  │   │   ├── editor/                       # SqlEditor、ResultTabs、ExplainPanel、ExecutionLog
  │   │   ├── structure/                    # ColumnsTab、IndexesTab、ForeignKeysTab、DdlPreview
  │   │   ├── er/                           # ErCanvas、TableNode、RelationEdge
  │   │   └── modals/                       # ConnectionModal、CommandPalette、DangerSqlModal、ExportModal
  │   ├── stores/                           # Zustand：connectionsStore、tabsStore、settingsStore
  │   ├── services/                         # ipc.ts 封装所有 Tauri invoke/listen 类型安全接口
  │   └── utils/                            # platform.ts 快捷键与平台判断、sqlGuard.ts 高危 SQL 静态检测
  ├── src-tauri/                            # Rust 后端核心
  │   ├── src/
  │   │   ├── main.rs / lib.rs              # Tauri 应用入口与 Command 注册
  │   │   ├── commands/                     # connection.rs、query.rs、schema.rs、export.rs
  │   │   ├── drivers/                      # 核心抽象层
  │   │   │   ├── mod.rs                    # DatabaseDriver Trait 与统一数据结构定义
  │   │   │   ├── sqlite.rs                 # rusqlite / sqlx sqlite 实现
  │   │   │   ├── mysql.rs                  # sqlx mysql 实现
  │   │   │   ├── postgres.rs               # sqlx postgres 实现
  │   │   │   └── type_mapper.rs            # 安全类型序列化，防止 JS 精度丢失
  │   │   ├── security/                     # keychain.rs 凭证存取、ssh_tunnel.rs SSH 隧道
  │   │   ├── storage/                      # app_db.rs 本地 SQLite 元信息管理与迁移
  │   │   └── assets/                       # sample_ecommerce.db 内置演示数据库
  ├── .github/workflows/                    # release.yml 双端自动打包与发布
  └── docs/                                 # PRD、架构图、截图素材
```

## **12.2 核心 Rust 接口契约（DatabaseDriver Trait）**

所有数据库引擎均须实现统一异步接口，核心方法定义如下：

* **ping(\&self) \-\> Result\<PingInfo\>**：返回连接延迟（ms）与服务端版本号。  
* **list\_databases(\&self) \-\> Result\<Vec\<DatabaseMeta\>\>**：获取数据库或 Schema 列表。  
* **list\_objects(\&self, db: \&str) \-\> Result\<Vec\<DbObjectMeta\>\>**：获取表、视图、函数及估算行数。  
* **get\_table\_schema(\&self, db: \&str, table: \&str) \-\> Result\<TableSchema\>**：获取字段（含 PK/FK/类型/默认值/注释）、索引与外键信息。  
* **execute\_query(\&self, req: QueryRequest, cancel\_token: CancellationToken) \-\> Result\<QueryResult\>**：支持超时、自动安全 LIMIT 与中途主动取消。  
* **commit\_changes(\&self, db: \&str, table: \&str, changes: Vec\<RowChange\>) \-\> Result\<CommitResult\>**：在单一事务中批量提交暂存的 INSERT/UPDATE/DELETE 并返回实际 SQL 与影响行数。  
* **explain\_query(\&self, db: \&str, sql: \&str) \-\> Result\<ExplainResult\>**：返回原生执行计划及解析后的摘要节点。

## **12.3 防精度丢失 CellValue 数据协议**

为彻底规避 JavaScript Number 丢失 64 位 BIGINT（雪花 ID）及高精度 DECIMAL 精度的问题，前后端 IPC 传输表格单元格统一使用带类型标签的结构：

* **Null**：前端渲染斜体低饱和 NULL，区分于空字符串。  
* **Int / BigInt / Decimal**：全部以 JSON String 传输，前端原样展示与提交编辑。  
* **Float / Bool / Text / DateTime / Json / Binary**：Binary（BLOB）默认仅传字节长度与前 64 字节摘要，按需在 Row Inspector 中加载。

## **12.4 核心 Tauri IPC Commands 清单**

| Command 名称 | 入参摘要 | 返回值摘要 | 安全/性能说明 |
| :---- | :---- | :---- | :---- |
| conn\_test | 连接配置 DTO（含临时密码） | PingInfo（延迟/版本） | 不落盘，超时默认 8s |
| conn\_save | 连接配置 DTO \+ 密码 | ConnectionMeta | 密码写入系统 Keychain |
| conn\_connect | connection\_id | SessionInfo | 建立独立连接池并缓存 Schema |
| schema\_objects | connection\_id, database | Vec\<DbObjectMeta\> | 优先读本地缓存，后台刷新 |
| schema\_table\_detail | connection\_id, db, table | TableSchema | 供网格表头与 SQL 补全使用 |
| query\_execute | query\_id, sql, limit, readonly | QueryResult（分页/截断） | 只读模式拦截写语句；支持取消 |
| query\_cancel | query\_id | bool | 触发后端 CancellationToken / KILL |
| grid\_commit | db, table, Vec\<RowChange\> | CommitResult | 单事务执行，PROD 须显式确认 |
| export\_stream | sql/table, format, path | ExportTaskId | 流式写入磁盘，通过 Event 推进度 |

# **13\. 本地元信息 SQLite Schema 设计**

应用自身数据存于 {app\_data\_dir}/rivet\_meta.db，包含以下 4 张核心表：

1. **connections**：id（TEXT PK）、name、group\_name、engine（sqlite/mysql/postgres/redis）、env（DEV/STAGING/PROD）、host、port、username、default\_db、use\_ssl、ssh\_config\_json、is\_readonly（INT）、keyring\_key、created\_at、updated\_at。  
2. **saved\_queries**：id（TEXT PK）、connection\_id（可空表示全局脚本）、folder\_name、title、sql\_content、created\_at、updated\_at。  
3. **query\_history**：id（INTEGER PK AUTOINCREMENT）、connection\_id、database\_name、sql\_content、duration\_ms、row\_count、status（ok/error/canceled）、error\_msg、executed\_at（默认保留最近 2000 条自动清理）。  
4. **er\_layouts**：id（TEXT PK）、connection\_id、database\_name、nodes\_json（各表卡片坐标）、custom\_relations\_json（用户手动补充的逻辑外键连线）、updated\_at。

# **14\. 生产安全护栏详细规则引擎（Safety Guardrails）**

安全护栏是 Rivet 区别于 Navicat 的核心招牌功能，分为三层防御：

* **视觉防呆层**：PROD 环境连接在顶部标题栏、左侧对象树圆点及对应标签页顶部固定显示克制的琥珀色/警示红指示条，避免窗口切换时看错环境。  
* **只读锁层（Safe Read-Only Mode）**：PROD 连接默认建议开启。开启后前端禁用网格编辑与删除按钮，后端 Rust 层同时对 SQL 进行词法首词与关键字校验，直接拒绝非 SELECT / SHOW / DESCRIBE / EXPLAIN 语句（支持右上角点击「临时解锁 15 分钟」）。  
* **高危 SQL 拦截层**：执行前通过本地静态分析检测以下模式并弹出二次确认框（高危级需手动输入目标表名或确认词）：  
  * DROP DATABASE / DROP SCHEMA / DROP TABLE / TRUNCATE TABLE（极高危）  
  * 无 WHERE 条件的 DELETE FROM 或 UPDATE ... SET（极高危）  
  * 含 ALTER TABLE ... DROP COLUMN（高危）

# **15\. 开源发布、CI/CD 与 GitHub 攒星执行策略**

## **15.1 GitHub Actions 双端自动构建与发布**

* 创建 .github/workflows/release.yml，监听 v\*.\*.\* Tag 推送。  
* 使用矩阵构建（matrix.platform）：  
  * macos-latest（生成 Apple Silicon aarch64 与 Intel x86\_64 .dmg / .app.tar.gz）  
  * windows-latest（生成 .msi 与 NSIS .exe 安装包）  
* 集成 tauri-apps/tauri-action 自动上传构建产物至 GitHub Release 草稿并生成更新日志。  
* 未配置商业签名证书期间，在 Release 说明与 README 中提供清晰的 macOS（xattr \-cr）与 Windows SmartScreen 首次打开指引。

## **15.2 开源冷启动与 README 结构规划**

* **首屏必备要素**：简洁 Logo \+ 一句话定位（轻量、现代、安全的跨平台开源数据库客户端）+ 高清深浅双主题 GIF/截图（展示 ⌘K、暂存编辑、EXPLAIN、ER 图）+ macOS/Windows 直链下载徽章。  
* **开箱即用体验**：应用内置只读/可重置的 sample\_ecommerce.db，首次启动无需配置任何环境即可完整体验所有核心页面。  
* **社区规范**：提供清晰的 CONTRIBUTING.md（说明本地 Rust/Node 启动方式与新增数据库 Driver 的扩展指南）、Bug/Feature Issue 模板，方便社区开发者提 PR 贡献新引擎。

## **15.3 首阶段验收清单（Phase 0 \+ MVP v0.1 Done Definition）**

* \[ \] macOS 与 Windows 均可从源码成功编译启动，自定义标题栏与窗口控制按钮无重叠错位。  
* \[ \] 首次启动自动挂载内置 SQLite 示例库，可流畅浏览表数据、搜索过滤并查看右侧 JSON 详情。  
* \[ \] 成功连接真实 MySQL 8 与 PostgreSQL 16，BIGINT（超过 2^53）与 DECIMAL 数值无精度丢失。  
* \[ \] 数据网格双击编辑后弹出底部浮动暂存条，可预览 UPDATE SQL 并以事务提交生效。  
* \[ \] SQL 控制台支持 ⌘⏎/Ctrl+⏎ 执行、无 WHERE 高危语句拦截以及慢查询中途 Cancel。  
* \[ \] 密码通过系统 Keychain / Credential Manager 存储，检查本地 rivet\_meta.db 无明文密码。