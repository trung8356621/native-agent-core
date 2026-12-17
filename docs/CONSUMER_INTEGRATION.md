# Consumer integration

1. Chọn `appId` riêng.
2. Cung cấp workspace và runtimeDir riêng.
3. Cung cấp permission policy.
4. Đăng ký MCP server của chính ứng dụng.
5. Không dùng storage của ứng dụng khác.

Cài local bằng `file:` hoặc GitHub tag. Không hard-code đường dẫn Windows tuyệt đối trong source commit.

SEO-OPS Desktop dùng adapter mỏng trong `desktop-agent` và vẫn giữ IPC hiện tại.
