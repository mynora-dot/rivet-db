# Rivet Spike 1 — 流式任务 IPC 契约（Tasks API）

## 1. 数据类型协议（`ValueEnvelope`）

所有 64 位整数（包括 19 位雪花 ID）均以字符串形式在 `Int64` 中传输，绝不经由 JS `Number`：

```json
{ "kind": "Null" }
{ "kind": "Int64", "text": "1871549203847000001" }
{ "kind": "Float64", "text": "12.5" }
{ "kind": "Text", "text": "payload-000001" }
{ "kind": "Blob", "byteLen": 64, "previewHex": "deadbeef" }
```

## 2. IPC Commands

### `task_start`
- **入参**：`request: TaskStartRequest`（`sql`, `ownerId`, `connGeneration`, `ackTimeoutMs?`），`onEvent: Channel<StreamEvent>`
- **安全校验**：后端自动从 Tauri `WebviewWindow` 提取真实 `window_label`、`webview_label` 与 `url`（不信任前端伪造来源），验证在允许窗口清单与本地安全 Origin 内。
- **返回**：`TaskStartResponse { taskId, connGeneration, maxInFlight: 4, maxRowsPerChunk: 500, maxChunkBytes: 262144 }`

### `task_ack`
- **入参**：`request: TaskAckRequest { taskId, ackSeq, ownerId, connGeneration }`
- **校验规则**：
  - 校验 `(window_label, webview_label, origin, owner_id, conn_generation)` 全量一致。
  - `ackSeq < nextExpectedAck` -> 拒绝（重复 ACK，不增加额度）。
  - `ackSeq >= nextSentSeq` -> 拒绝（超前/伪造 ACK，不增加额度）。
  - 合法时释放 `(ackSeq - nextExpectedAck + 1)` 额度并唤醒 worker。

### `task_cancel`
- **入参**：`request: TaskCancelRequest { taskId, ownerId, connGeneration, reason? }`
- **返回**：`CancelAck { taskId, state: "Signaled" | "AlreadyTerminal" }`
- **行为**：触发 `rusqlite::InterruptHandle::interrupt()`，唤醒背压 `Condvar`，等待或推进单一终态 `Terminal(Cancelled)`，并释放连接与线程资源。

## 3. Channel 事件流（`StreamEvent`）

1. `Chunk { taskId, connGeneration, seq, columns, rows, byteSize }`
2. `Terminal { taskId, connGeneration, status: "Completed" | "Cancelled" | "Failed", totalRows, totalChunks, reason? }`
