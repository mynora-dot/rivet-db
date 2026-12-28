# Rivet DB 第三轮生产可靠性整改计划

状态：本地整改与实库验收已完成，远端 CI 和正式发布另行验收。执行结果见 [第三轮验收记录](../production-readiness.md)。基线：[第二轮实库验收](../production-readiness.md)。目标是解决 5 个已复现的故障用例，并防止相同错误扩散到其他写入入口。按一名熟悉项目的全栈开发者、测试服务可用估算，共 7–8 人日。每个 PR 同时交付代码、回归测试和验收记录。

| 顺序 | 交付 | 估算 | 完成条件 |
| --- | --- | ---: | --- |
| 1 · P0 | 显式事务提交、审计、控制台联动 | 2 天 | 两个 `lost_reply` 通过，提交前断线、提交成功、明确拒绝和审计失败的结果可区分 |
| 2 · P0 | 其他写入入口复用相同判断 | 2–3 天 | 每条开放写入路径均有验证记录，未通过的入口在生产环境保持禁用 |
| 3 · P1 | 导出等待时可取消、超时后回收连接 | 1.5 天 | 两个 SQL `stall` 通过，复测排队、无首行和流中停顿 |
| 4 · P1 | Redis 初始化和命令等待有上限 | 0.5 天 | `redis_stall` 通过，补测 SELECT 和命令应答丢失 |
| 5 · 验收 | 实库复测、CI、上线与回退说明 | 1 天 | 5 个故障用例连续 3 轮通过，6 个负载用例及原有回归通过，无跳过 |

PR 2 依赖 PR 1；PR 3、4 可独立开展。下文超时值是首轮建议值，集中配置，测试可注入更短时限。任何超时都不能作为数据库已回滚的证据。

## PR 1：提交应答丢失时，阻止误重试

涉及 `src-tauri/src/api/protocol_v1.rs`、`src-tauri/src/commands/transaction.rs`、`src/ipc/query_v1.ts`、`src/sql/SqlConsole.tsx`。

- [x] Rust 和 TypeScript 同步增加 `COMMIT_OUTCOME_UNKNOWN`，通过 `details` 携带 `phase`、`auditIds`、`retryable: false` 和连接代次。复用现有 `requestId`，不传原始 SQL、参数或凭据。
- [x] 以发起 COMMIT 为界区分提交前检查和提交结果。PostgreSQL 事务状态预检单独限时 5 秒；若数据库明确报告事务已中止，保留可回滚状态。提交等待默认 15 秒，超时、断线或无法判定的驱动错误按结果未知处理。保留结构化驱动错误到分类完成，避免先转字符串。
- [x] 结果未知时关闭对应物理连接，移除失效事务，审计保留 `pending`，禁止自动重放。只有明确提交成功才标记 `committed`，已确认回滚才标记 `compensated`。数据库已提交但审计更新失败，沿用 `AUDIT_WRITE_FAILED` 并返回 `outcome: committed`，不能显示提交失败。
- [x] 控制台按错误码处理，显示持续提示：“提交结果未知，数据可能已写入。请先按业务唯一键核对，勿重复执行。”提供复制请求号和查看审计入口。刷新事务状态，失效会话不能继续提交或回滚；保留编辑内容，不自动重发。已提交但审计失败单独提示。
- [x] 实库断言：独立连接在提交前看到 0 行、应答被拦截时看到 1 行、重连后仍只有 1 行；在 35 秒静默窗口结束前返回专用错误码，审计仍待核对。保留提交前断线的 0 行对照。新增前端测试，确保不会叠加通用“提交失败”提示。

## PR 2：核对所有远端写入入口

下列入口属于代码复核范围，不能直接把手动事务的复现结果算作它们的测试结果。

| 入口（`src-tauri/src/commands/`） | 修改和验收 |
| --- | --- |
| `query.rs`、`mutation.rs` | SQL 脚本、自动提交语句和网格提交复用结果分类；网格保留待核对内容，刷新后再允许提交。 |
| `data_sync.rs`、`ops.rs` | 对同步和恢复的最终提交注入丢应答。不能将未知结果改为 `failed` 或宣称已回滚；禁止直接重放，要求重新比对目标。 |
| `schema.rs` | PostgreSQL DDL 核对实际对象状态；MySQL 隐式提交单独处理，可能部分生效时提示刷新结构、重新生成计划，禁止直接重用旧计划。 |

- [x] 为每个入口记录引擎、故障注入点、独立连接查到的结果、审计状态和用户提示。区分明确拒绝、已确认提交和无法确认三类结果。无法复测的入口由后端限制生产写入，不只隐藏按钮。

## PR 3：导出取消不依赖服务器返回下一行

涉及 `src-tauri/src/commands/transfer.rs`、`src-tauri/tests/reliability/silence.rs`、`load.rs`。

- [x] 在 `TransferTaskRegistry` 中增加可唤醒等待者的取消通知，保留同步任务使用的原子标记。按任务 ID 取消，覆盖取连接、描述列、等首行和取下一行；检查先取消后订阅的竞态。
- [x] 远端导出使用 `tokio::select!` 同时等待取消、数据库响应与空闲超时。保留连接池现有获取时限，建议首行等待 60 秒，流中连续无数据 30 秒，每次收到数据重置；不对整个大表导出设置 30 秒总时限。
- [x] 中断后丢弃未读完的物理连接，清除临时文件和注册项，保留旧目标文件。区分主动取消、超时和正常完成；原子替换完成后不能再报告取消。
- [x] 验收：保留第 20 秒触发取消的场景，要求 1 秒内返回、网络放行前注销任务。新增不主动取消的静默超时用例、排队取消、首行前取消及持续有数据超过 30 秒的正常导出。复测 4 个任务取消 1 个，其余 3 个逐行一致，并验证连接池恢复全部容量。

## PR 4：Redis 超时覆盖连接初始化

- [x] 在 `src-tauri/src/drivers/redis.rs` 保留 TCP 建连 5 秒上限，AUTH 与 SELECT 共用 8 秒初始化预算；命令写入和响应读取共用 8 秒。每段均覆盖读和写，超时关闭连接，返回脱敏阶段信息。
- [x] AUTH、SELECT、PING 分别阻塞，要求初始化或命令阶段在 8 秒预算加 1 秒调度余量内结束，恢复后新 PING 正常。对测试专用计数键模拟 INCR 已执行但响应丢失，验证不自动重试、计数只增加一次，使用过期时间兜底清理。

## PR 5：验收和发布决策

沿用[验收记录中的隔离服务与环境变量](../production-readiness.md)。不得降低现有断言或靠延长观察窗口通过。将短故障回归纳入 `.github/workflows/ci.yml` 的实库作业；负载测试在独立进程串行运行，避免混淆峰值内存。保存脱敏日志、测试版本和数据库版本。

```sh
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --test live_reliability -- silence:: --ignored --nocapture --test-threads=5
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --test live_reliability -- writes:: export_wait --ignored --nocapture --test-threads=4
cargo test --release --locked --manifest-path src-tauri/Cargo.toml --test live_reliability -- load:: --ignored --nocapture --test-threads=1
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path src-tauri/Cargo.toml -- --nocapture
pnpm exec tsc --noEmit
pnpm test
pnpm build
```

- [x] 单独复跑第一轮 `live_reliability` 的 7 项显式用例，覆盖百万行、硬断线与恢复。核对实际执行数量，出现 `[SKIPPED]` 不算通过。
- [x] 对比同环境宽表、大文本、8 任务基线，耗时或峰值 RSS 增长超过 20% 时复测 3 次并解释原因。任何内容不一致、旧文件被覆盖、重复写入或长期占用连接均阻断放行。
- [x] 验收通过后仅开放隔离预发布环境。生产写入仍受双平台认证、安装升级和回退验收约束。出现结果误报时先撤销写权限，保留审计和待核对记录，使用独立只读连接逐笔确认，不批量重放。

**另行排期：** 完整大 BLOB 流式导出涉及独立二进制读取与脱敏。本轮保留 `PrecisionLoss` 拒绝截断数据及原文件保护，不扩大普通结果集的预览容量。
