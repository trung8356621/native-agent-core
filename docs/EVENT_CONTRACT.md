# Event contract

Mỗi event có `appId`, `sessionId`, `turnId`, `providerId`, `timestamp`, `correlationId`.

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

Event gốc vẫn nằm trong `event` để Desktop giữ contract IPC hiện tại. Provider không bị bắt phát event mà runtime không có.
