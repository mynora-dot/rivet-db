# ADR-0001: 基于专属 SQLite Worker 与 Credit/ACK 的有界流式查询协议

- **状态**：已采纳（Phase 0 / Spike 1 落地）
- **日期**：2026-12-24

## 背景与约束

1. `rusqlite::Connection` 是 `!Sync` 且不宜在异步 executor 线程间迁移；直接在 Tokio Future 中持有借用连接会触发编译错误（`E0277` / `E0621`）或阻塞异步运行时。
2. Tauri 2 `Channel::send()` 仅表示 IPC 投递成功，不具备端到端前端消费背压；如果后端无节制读取 10 万+行，会导致前端内存暴涨或卡死。
3. JavaScript `Number` 无法安全表示 64 位整数（超过 `2^53 - 1` 会丢精度），因此所有 64 位整数与雪花 ID 必须在 Rust 侧即封装为带类型标签的字符串（`ValueEnvelope`）。

## 决策

1. **专属 Worker 线程模型**：每个 SQLite 查询任务由专属 OS 线程独占 `rusqlite::Connection`，并导出 `InterruptHandle` 给 `TaskManager` 用于实时中断执行。所有消息（`QueryRequest` / `StreamEvent`）均为 owned 类型。
2. **双维度分块上限**：单块最多 `500` 行，且序列化 JSON 字节数严格 `<= 256 KiB`（在装配行时动态估算并提前刷新，绝不越界）。
3. **显式 Credit/ACK 背压**：
   - `MAX_IN_FLIGHT = 4`：未确认分块上限为 4。
   - Worker 发送 `seq` 前必须在 `Condvar` 闸门上申请额度；满额时阻塞等待前端调用 `task_ack`，同时支持被取消信号与 `ack_timeout` 立即唤醒。
   - `task_ack(ack_seq)` 仅接受满足 `next_expected_ack <= ack_seq < next_sent_seq` 的合法递增确认；重复、超前或非法 ACL 的 ACK 均拒绝且不释放额度。
4. **单一终态保证**：通过状态机确保每个 `task_id` 无论经由正常完成、显式取消、ACK 超时、发送失败还是窗口销毁，**至多且恰好发射一次 `StreamEvent::Terminal`**。
