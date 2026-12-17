# Troubleshooting

| Hiện tượng | Việc cần kiểm tra |
|---|---|
| Cannot find module | Consumer đã cài package và Node >= 20 |
| `not_installed` | CLI provider hoặc dependency codex-acp |
| `security_blocked` | Opt-in đúng finding, không nới permission |
| `auth_required` | Login provider hoặc API key consumer |
| MCP unsupported | Runtime có quảng bá HTTP MCP không |
| Orphan process | Gọi `session.close()` và `agent.shutdown()` |
| Desktop không resolve package | `npm install` trong desktop-agent sau khi library đổi version |
