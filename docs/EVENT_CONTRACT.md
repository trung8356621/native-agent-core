# Event contract

Mỗi event có `appId`, `sessionId`, `turnId`, `providerId`, `timestamp`, `correlationId`. Khi session hoặc lượt có `externalRunId`, event có thêm `externalRunId` (xem [RUN_CONTROL.md](RUN_CONTROL.md)); không có thì không xuất hiện.

| Public type | Nguồn ACP hiện tại |
|---|---|
| `session.created` | core |
| `session.ready` | core |
| `turn.started` | `run.started` |
| `message.delta` | `message.delta` |
| `tool.started` | `tool.started` |
| `tool.completed` | `tool.completed` |
| `permission.request` | `approval.required` |
| `usage.updated` | `usage.updated` / `usage.turn` |
| `turn.completed` | `run.completed` |
| `turn.failed` | `run.failed` |
| `turn.cancelled` | `run.cancelled` |
| `session.closed` | core |
| `session.resume_failed` | core: `{ reason, message, policy }` |
| `session.permission_mode_changed` | core: runtime rời chế độ đã yêu cầu, `{ expected, actual }`; lượt bị hủy |
| `session.save_failed` | core: không lưu được định danh phiên sau lượt, `{ message }` |
| `turn.outcome` | core: một lần cho mỗi `session.run()`, `{ outcome, budget }` |
| `budget.exceeded` | core: khi chạm một giới hạn budget, `{ budget: { limit, value, max } }` |

Event gốc vẫn nằm trong `event` để Desktop giữ contract IPC hiện tại. Provider không bị bắt phát event mà runtime không có.
