# Storage and credentials

Core nhận implementation từ consumer:

- SettingsStore
- CredentialStore
- SessionStore
- ConversationStore

`createMemoryStorage(appId)` dùng cho test và ví dụ. Mỗi `appId` có namespace riêng.

Định danh phiên bền vững dùng `sessionStore` riêng (0.3.0), xem [DURABLE_SESSIONS.md](DURABLE_SESSIONS.md).

Electron adapter mã hóa credential bằng `safeStorage` do host truyền vào. Core không đọc AppData, SQLite Desktop hay keystore nếu consumer không đưa vào.

Không migrate dữ liệu Desktop trong bản 0.1.0.
