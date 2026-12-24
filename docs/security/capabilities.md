# Rivet Spike 1 — Tauri 2 Capability & CSP 安全基线

## 1. 窗口与命令权限矩阵

| 窗口 Label | 允许 Origin | 允许 Commands | 拒绝项 |
| :--- | :--- | :--- | :--- |
| `main` | `tauri://localhost`, `http://tauri.localhost`, `https://tauri.localhost`, `http://localhost:1420` (仅 dev) | `task_start`, `task_ack`, `task_cancel`, `spike_dataset_info` | 任意文件系统路径读写、任意远程 URL 代理、未注册命令 |
| 其他窗口（如 `popup` / 远程页面） | 无 | **全部拒绝** | 拒绝 `start` / `ack` / `cancel` |

对应配置文件：
- `src-tauri/capabilities/main.json`
- `src-tauri/permissions/tasks.toml`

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
