# MCP integration

Consumer đăng ký server. Core kiểm tra tên, URL và transport.

- HTTP: mặc định
- Stdio: chỉ khi `mcpTransports` cho phép
- Transport khác: `unsupported`

Core không gọi tool thay agent, không chuyển header giữa các server, không cài Playwright/Browser/Search MCP.

Header trong log bị redaction. Session ACP chỉ nhận HTTP MCP nếu runtime quảng bá `mcpCapabilities.http`.
