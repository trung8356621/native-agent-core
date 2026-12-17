# RPA integration — planned

RPA Social Automation chưa được tích hợp trong task này.

Source local đọc được: `D:\work-app\rpa-social-automation-system`. Đây là Electron app, module ESM, có Puppeteer. Chưa có Native Agent Core dependency.

Hướng tích hợp dự kiến, chưa implement:

- `appId: 'rpa'`
- Workspace riêng, không dùng workspace SEO-OPS
- DOM-first authoring: observation có cấu trúc do RPA cung cấp, không để provider tự do browser
- Browser tool chỉ được thêm nếu Owner cấp policy riêng. Core mặc định deny shell và browser
- MCP server của RPA đăng ký qua `mcpServers`
- Structured observation đưa vào prompt hoặc embedded resource do RPA đọc trước

Không ghi RPA đã chạy trên library này.
