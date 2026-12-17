# Native Agent Core

[English](README.md)

[![CI](https://github.com/trung8356621/native-agent-core/actions/workflows/ci.yml/badge.svg)](https://github.com/trung8356621/native-agent-core/actions/workflows/ci.yml)

**Runtime Node.js dùng lại được cho native AI agent**, tách từ một ứng dụng tự động hóa SEO đang chạy thật.

Xây ứng dụng có agent mà không phải viết lại tích hợp provider, quản lý session, cấu hình MCP và xử lý permission.

## Native Agent Core giải quyết vấn đề gì?

Mỗi native agent CLI có cách khởi động process, đăng nhập, session và hỏi quyền tool riêng. Ứng dụng nhúng các CLI này thường phải copy cùng một lớp kết nối: chạy provider, stream sự kiện, hủy lượt, đăng ký MCP và mặc định từ chối tool không an toàn.

Native Agent Core giữ runtime đó trong một thư viện. Ứng dụng chủ vẫn giữ prompt, tool nghiệp vụ, storage và giao diện.

## Tính năng chính

- API `createAgent()` cho host Node.js và Electron
- Điều phối session ACP: tạo, stream, hủy, resume, đóng
- Adapter OpenCode, Codex, Antigravity và một provider Responses API thử nghiệm
- Đăng ký MCP server do consumer cung cấp
- Permission mặc định deny
- Cách ly workspace và credential theo `appId`
- Provider ACP giả để demo và test, không cần API key

## Cài đặt

Cần Node.js 20 trở lên. Package phân phối từ repository GitHub public này. Chưa publish lên npm (`private: true`).

```bash
npm install github:trung8356621/native-agent-core#v0.1.1
```

Cài từ repository public không cần đăng nhập GitHub. Hãy pin tag hoặc commit.

## Quick Start

```bash
npm install
npm test
node examples/node-basic/index.js
```

Mock provider không gọi model thật và không tốn phí.

## Provider

| Provider | Trạng thái | Ghi chú |
|---|---|---|
| `opencode` | Implemented, security opt-in | Mặc định model miễn phí, không tự chuyển sang trả phí |
| `openai-codex` | Implemented, security opt-in | Chỉ ChatGPT login, không dùng API key |
| `google-antigravity` | Implemented, security opt-in | Kiểm tra decoy trên Windows 10 chưa đạt |
| `fosta` | Experimental | Cần API key do consumer cung cấp, không hỗ trợ MCP |
| `anthropic-claude-code` | Policy blocked | Không khởi động |
| `mock-acp` | Test và demo | Không phải model thật |

Dự án này không phải đối tác chính thức của các nhà cung cấp AI.

## Tài liệu

Tài liệu chi tiết nằm trong `docs/`. Bản tiếng Anh là README chính: [README.md](README.md).

## Giấy phép

MIT. Xem [LICENSE](LICENSE).
