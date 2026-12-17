# Security

- Không lưu credential trong repository.
- Provider login thuộc provider runtime. Core không đọc token provider.
- Environment của ACP child bị lọc các API key trả phí.
- Permission mặc định deny. Shell và browser tool không được tự cấp.
- Log và header MCP phải redaction.
- Báo lỗ hổng cho Owner. Không mở public issue chứa secret.
