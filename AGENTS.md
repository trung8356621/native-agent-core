# Native Agent Core — Agent rules

- Đây là thư viện runtime dùng chung, repository public. Không đưa business logic của SEO-OPS, RPA hoặc Zyvavu vào core.
- Không hard-code credential, token, cookie, site_id, Owner, SEO-OPS URL hoặc MCP tool của một consumer.
- Generic core không được `require('electron')`.
- Test không gọi provider thật, không dùng quota thật, không login, không mở browser.
- Provider bị policy hoặc security chặn thì giữ nguyên trạng thái. Không tự mở khóa.
- Không tự fallback từ provider miễn phí sang provider trả phí.
- Không tự retry tool mutation khi chưa biết lần gọi trước đã thành công hay chưa.
- Public API phải giữ backward compatibility trong cùng major version. Đổi contract thì tăng version và ghi CHANGELOG.
- Capability chưa xác minh ghi `unknown`.
- Default permission là deny.
- Thêm provider: adapter + capability thật + test mock + cập nhật `docs/PROVIDERS.md`.
- Phát hành: lint, test, clean install consumer, security scan file staged, commit, tag đúng version.
- Không commit `.env`, key, transcript, SQLite, AppData, `node_modules`.
