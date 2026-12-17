# Permission policy

Default deny.

Consumer cung cấp:

- `allowedTools`
- `serverNames`
- `autoAllowTools`
- `permissionTimeoutMs`
- hoặc permission plugin cho ACP proxy

Plugin Desktop giữ allowlist SEO-OPS và quy tắc đọc trùng. Core không chứa `seo.site_list` hay tool SEO khác.

Shell và các kind `execute`, `edit`, `delete`, `move`, `fetch` bị từ chối nếu policy không khớp allowlist.
