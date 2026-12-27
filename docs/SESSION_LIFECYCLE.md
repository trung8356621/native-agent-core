# Session lifecycle

1. `createSession` kiểm tra provider usable.
2. Runtime start một lần cho mỗi provider.
3. `session/new` hoặc resume.
4. `run` từ chối double submit bằng `busy`.
5. Cancel gửi `session/cancel`.
6. Provider exit làm turn fail với `offline`.
7. `close` gỡ listener.
8. `shutdown` hủy session còn mở và dừng runtime.

Resume nghiêm ngặt, lưu phiên và khôi phục sau khi khởi động lại: [DURABLE_SESSIONS.md](DURABLE_SESSIONS.md).

Core không tự retry một turn. Retry là hành động tường minh của consumer.
