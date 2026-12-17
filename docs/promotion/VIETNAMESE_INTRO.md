# Giới thiệu Native Agent Core

Native Agent Core là thư viện Node.js dùng lại được để chạy native AI agent. Thư viện được tách từ runtime của một ứng dụng SEO automation đang có, không phải viết lại từ đầu.

Vấn đề kỹ thuật: mỗi ứng dụng muốn nhúng OpenCode, Codex hoặc Antigravity đều phải tự xử lý process, session ACP, stream, hủy lượt, MCP và permission. Nếu để lớp này trong một sản phẩm, ứng dụng sau sẽ phải copy lại.

Thư viện giữ phần runtime chung. Ứng dụng chủ vẫn giữ prompt, tool nghiệp vụ, storage và giao diện.

Repository: https://github.com/trung8356621/native-agent-core

Đây là bản `0.1.x`. Thư viện chưa phải dịch vụ production, không phải SDK chính thức của nhà cung cấp AI, và chưa tích hợp các ứng dụng khác ngoài phần runtime đã tách.
