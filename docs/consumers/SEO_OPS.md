# SEO-OPS Desktop integration

Đã thực hiện trong working tree `D:\work\desktop-agent`. Chưa commit repository Desktop.

Desktop giữ:

- SEO-OPS MCP client và tool names
- Permission policy `autoAllowSeoTools`
- SessionService, prompt, skill, Planning, Foundation
- SQLite, settings, Electron IPC
- Profile Antigravity `seo-ops-desktop`

Desktop dùng Native Agent Core cho ACP client, ACP proxy, process discovery, provider status, model config, quota, Responses API và embedded inputs.

Các file Desktop tương ứng là adapter mỏng. Regression `npm test`: 445/445 PASS sau tích hợp.

Không đổi thao tác chọn provider của Owner. Không chạy `npm start` trong task này.
