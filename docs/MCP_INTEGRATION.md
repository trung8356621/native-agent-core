# MCP integration

Consumer đăng ký server. Core kiểm tra tên, URL và transport.

- HTTP: mặc định
- Stdio: chỉ khi `mcpTransports` cho phép
- Transport khác: `unsupported`

Core không gọi tool thay agent, không chuyển header giữa các server, không cài Playwright/Browser/Search MCP.

## appTools và tên server

`appTools` ánh xạ tool MCP sang capability của ứng dụng (operation `app`). Provider gửi tên khác nhau: Antigravity bọc mọi lệnh trong `call_mcp_tool` (ServerName/ToolName), OpenCode thêm tiền tố `server_tool`. Core so khớp theo:

1. `server/tool` (khóa đầy đủ, luôn ưu tiên);
2. chỉ khi session có đúng một MCP server: tên tool của provider, rồi tên tool MCP trần.

Khi có từ hai server trở lên, khóa trần không ánh xạ capability; yêu cầu giữ operation `mcp` (fail closed). Luôn khai báo `server/tool`.

## Nhận diện tool MCP của host trong session bảo mật

Bộ giám sát tool của session `restricted` coi tool ngoài danh sách tool gốc của provider là `tool.unexpected` và dừng lượt. Tool MCP của host chỉ được nhận diện khi host đã khai báo nó cho chính session đó:

- khóa `appTools` dạng `server/tool`, với `server` là MCP server đã gắn vào session (server của session khác, khóa trần đều bị bỏ qua);
- chỉ các cách viết có tên server được chấp nhận: `server_tool` (OpenCode 2.5.1), `mcp__server__tool`, `mcp_server_tool`, `server.tool`, `server/tool`;
- hai tool khai báo cùng ra một cách viết (server `a` + tool `b_c` và server `a_b` + tool `c` đều là `a_b_c`): không nhận diện, và tầng quyền cũng không gán server nào (fail closed);
- cách viết trùng tên tool gốc của provider (`knownTools`, ví dụ server `apply` + tool `patch` = `apply_patch` của OpenCode) hoặc tên provider luôn cấm (`isDeniedTool`, ví dụ `opencode_*`): không nhận diện, yêu cầu quyền bị từ chối.

Nhận diện không phải là cho phép: tool được nhận diện vẫn đi qua permission engine (operation `app` với capability của nó), mặc định vẫn là deny. Tool không khai báo vẫn dừng lượt với `tool.unexpected`.

## Hủy tác vụ MCP

Hủy lượt (`session.cancel()`, `AbortSignal`, budget) từ chối các yêu cầu quyền đang chờ và yêu cầu provider dừng. Core không dừng được tác vụ MCP đã được gửi đi: host dùng chung `AbortSignal` cho lượt và handler MCP của mình (xem `examples/consumer-run`). MCP server chạy ngoài tiến trình phải nhận tín hiệu hủy theo run và tự dừng. Hủy không hoàn tác thao tác đã ghi.

Header trong log bị redaction. Session ACP chỉ nhận HTTP MCP nếu runtime quảng bá `mcpCapabilities.http`.
