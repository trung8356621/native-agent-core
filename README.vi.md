# Native Agent Core

[English](README.md)

[![CI](https://github.com/trung8356621/native-agent-core/actions/workflows/ci.yml/badge.svg)](https://github.com/trung8356621/native-agent-core/actions/workflows/ci.yml)

**Runtime Node.js dùng lại được cho native AI agent.** Kết nối provider CLI, chạy session, đăng ký MCP tool với permission mặc định deny, và từ 0.2.0:

> **Import Skill AI của cộng đồng, chuyển chúng về đúng năng lực mà ứng dụng của bạn đang có, và quản lý phiên bản mà không phụ thuộc vào một provider.**

## Phạm vi

Native Agent Core tập trung vào việc tích hợp các native AI agent runtime vào ứng dụng, gồm điều phối session, MCP, quản lý permission và Skill AI dùng lại được. Tích hợp trực tiếp LLM API thuộc về hạ tầng provider của ứng dụng host.

## Thư viện giải quyết vấn đề gì?

**Agent runtime.** Mỗi native agent CLI có cách khởi động process, đăng nhập, session và hỏi quyền tool riêng. Ứng dụng nhúng các CLI này thường phải copy cùng một lớp kết nối: chạy provider, stream sự kiện, hủy lượt, đăng ký MCP và từ chối tool không an toàn. Native Agent Core giữ lớp đó trong một thư viện.

**Skill.** Cộng đồng chia sẻ Skill AI dưới dạng thư mục Markdown (`SKILL.md`, references, agent definition) viết cho một runtime cụ thể: gọi tool của runtime đó, chạy script của nó, giả định quyền của nó. Dán thẳng vào prompt thì hoặc không chạy (tool không tồn tại trong app) hoặc không an toàn (nội dung đòi shell). Skill Engine đọc Skill như dữ liệu không tin cậy, ánh xạ nhu cầu của Skill sang capability mà app thật sự cung cấp, dùng chính Agent của bạn để viết lại thành Native Skill có phiên bản, kiểm tra kết quả, rồi để người dùng kích hoạt, cập nhật hoặc rollback. App tiếp tục chạy offline với phiên bản đã kích hoạt, không bị buộc vào repository gốc hay một AI provider.

## Tính năng chính

Runtime (0.1.x):

- `createAgent()` cho host Node.js và Electron; session ACP: tạo, stream, hủy, resume, đóng
- Adapter ACP cho OpenCode, Codex và Antigravity
- MCP server do consumer cung cấp, permission mặc định deny, cách ly theo `appId`
- Provider ACP giả để demo và test, không cần API key

Bảo mật (0.2.0):

- Execution profile: `skill-porting` (không có tool nào), `restricted` (host quyết định từng yêu cầu tool), `standard` (hành vi 0.1.x)
- Session bảo mật chạy provider trong job riêng đã xác minh (OpenCode 2.5.1: config ask-gate bắt buộc; Antigravity CLI 1.5.32, 1.6.0, 1.6.1 và 1.6.2: prompt strict, deny rule, hook chặn tool và ghi nhận tool đã chạy; cả hai có HOME và state riêng, pin phiên bản, dọn dẹp)
- Permission engine theo thao tác và tài nguyên: giới hạn provider → profile → loại trừ bắt buộc → rule cho phép → callback của host; quyết định 1 lần/phiên/lâu dài do ứng dụng lưu
- Chuẩn hóa đường dẫn trên Windows (traversal, symlink, junction, UNC, device path, ADS); file nhạy cảm (.env, key, kho credential) không thể mở bằng allowlist
- Theo dõi tool theo call id, kiểm tra workspace và state của provider, sự kiện bảo mật có che secret
- `SecuredConnection` cho chat dài hạn trong ứng dụng; mô tả bảo mật dạng máy đọc được (`osIsolation: false`)

Đây là kiểm soát **hợp tác** (provider phải hỏi trước khi dùng tool), không phải sandbox hệ điều hành. Job OpenCode bảo mật không dùng phiên đăng nhập OpenCode của bạn, nên chỉ có model miễn phí không cần đăng nhập. Chi tiết: [docs/SECURITY_MODEL.md](docs/SECURITY_MODEL.md), [docs/PERMISSIONS.md](docs/PERMISSIONS.md).

Skill Engine (0.2.0, tùy chọn):

- Import từ GitHub public (pin theo commit) hoặc thư mục local, có hash, nhận diện license, giới hạn chặt
- Phát hiện Skill, Skill con, agent definition, reference và yêu cầu runtime, không cần AI
- Registry capability do host khai báo; mọi ánh xạ do Agent đề xuất đều được kiểm tra, tool tự bịa và nâng quyền bị từ chối
- Porting bằng AI qua `createAgent()` sẵn có, có retry, checkpoint, resume, hủy
- Schema Native Skill có phiên bản, validator, preview kèm độ phủ và thay đổi, kích hoạt rõ ràng
- Kiểm tra cập nhật không gọi AI, port bản cập nhật thành candidate, customization giữ qua cập nhật, rollback
- Context builder theo budget, không bao giờ cắt quy tắc bắt buộc
- Store in-memory và filesystem ghi nguyên tử, hoặc adapter riêng; TypeScript declaration; mã lỗi ổn định

Hệ sinh thái Skill (0.2.0, tùy chọn):

- Mỗi Skill tách ba lớp: **kiến thức** (giữ lại cả khi thiếu công cụ), **yêu cầu** (tag chức năng, mức độ, `anyOf`/`allOf`, tên công cụ gốc) và **thực thi**
- Taxonomy chức năng do host định nghĩa (hợp đồng có phiên bản, alias, chế độ dữ liệu, deprecation, đề xuất chưa xác minh); Core không chứa từ vựng nghiệp vụ
- Registry công cụ (đã tích hợp / dự kiến / đề xuất), chi phí, trạng thái kết nối theo người dùng và website
- Matcher tất định không gọi AI, mức sẵn sàng nhiều chiều không dùng phần trăm, tự tính lại khi kết nối công cụ mà không cần port lại
- Nhu cầu công cụ, context kiến thức theo budget, so sánh phiên bản theo từng lớp

## Cài đặt

Cần Node.js 20 trở lên. Package phân phối từ repository GitHub public này, chưa publish lên npm (`private: true`). Hãy pin tag hoặc commit:

```bash
npm install github:trung8356621/native-agent-core#v0.1.1
```

Tag `v0.2.0` sẽ được tạo sau khi duyệt release. Trước đó, để thử Skill Engine hãy pin một commit của nhánh `feature/skill-porting-engine`.

## Quick Start (dưới 5 phút, không cần API key)

```bash
git clone https://github.com/trung8356621/native-agent-core.git
cd native-agent-core
npm install
npm test
node examples/node-basic/index.js
node examples/skill-porting/index.js
```

Mock provider không gọi model thật. Kết quả "port" của mock là phép biến đổi cố định để chạy thử pipeline, không phải kết quả AI.

## Skill: luồng sử dụng

```js
const { createAgent, createSkillManager, createFileSystemSkillStore } = require('@trung8356621/native-agent-core');

const agent = createAgent({ appId: 'my-app', provider: 'opencode', permissionPolicy: { allowedTools: [], autoAllowTools: false } });
const skills = createSkillManager({
  appId: 'my-app',
  agent,
  storage: createFileSystemSkillStore({ root: '/path/to/app-data/skills' }),
  capabilities: [
    { id: 'article.read', description: 'Đọc bản nháp bài viết', permissions: ['read'] },
    { id: 'browser.read', description: 'Tải và render trang public', permissions: ['read'], satisfies: ['network:network.fetch'] },
  ],
});

const source = await skills.importGithub({ repository: 'owner/repo', ref: 'main', path: 'skills' });
const catalog = await skills.discover(source);
const preview = await skills.port({ source, skillIds: ['selected-skill'] });
await skills.activate(preview.id);          // chỉ sau khi người dùng xác nhận

const ctx = await skills.buildContext({ skillIds: ['selected-skill'], task: 'review bản nháp', budget: 4000 });
// ctx.context đưa vào prompt; ctx.skills ghi version, hash, commit nguồn để audit

const updates = await skills.checkUpdates(); // không gọi AI
const next = await skills.prepareUpdate('selected-skill');
await skills.rollback('selected-skill');
```

Không có Agent thì item trả về `provider_required`, thư viện không giả kết quả. Chi tiết: [docs/skill-engine.md](docs/skill-engine.md).

## Mô hình bảo mật

- Nội dung upstream là dữ liệu. Không bao giờ được thực thi, không tự đăng ký MCP, không tự cấp tool, không đổi policy của host.
- Đường dẫn được chuẩn hóa; path traversal, symlink, submodule bị bỏ qua; redirect chỉ trong host GitHub; giới hạn kích thước, số file, thời gian.
- Header xác thực lấy từ adapter của host và không được lưu; secret bị che trong prompt, lỗi và context.
- Prompt porting không chứa dữ liệu host, chỉ mô tả capability.
- Porting chạy trong profile `skill-porting`: mọi yêu cầu tool bị từ chối; tool vẫn chạy, file thay đổi bất thường hoặc state provider thay đổi → hủy kết quả (`ISOLATION_BREACH`).
- Kết quả Agent được kiểm tra: capability lạ, nâng quyền, trường phạm vi, chỉ thị injection và secret đều bị từ chối.
- Kích hoạt phải rõ ràng và được kiểm tra lại; license không xác định cần xác nhận.

Chi tiết: [docs/skill-security.md](docs/skill-security.md).

## Provider

| Provider | Trạng thái | Profile bảo mật | Ghi chú |
|---|---|---|---|
| `opencode` | Implemented, security opt-in | Đã xác minh (2.5.1) | Mặc định model miễn phí, không tự chuyển sang trả phí |
| `openai-codex` | Implemented, security opt-in | Không hỗ trợ | Chỉ ChatGPT login, không dùng API key |
| `google-antigravity` | Implemented, security opt-in | Đã xác minh (agy 1.5.32, 1.6.0, 1.6.1, 1.6.2) | Profile `standard` vẫn bị chặn trên Windows 10; agy 1.5.24 trở xuống bị từ chối |
| `anthropic-claude-code` | Policy blocked | Không hỗ trợ | Không khởi động |
| `mock-acp` | Test và demo | Test double | Không phải model thật |

Dự án này không phải đối tác chính thức của các nhà cung cấp AI, cũng không liên kết với tác giả các Skill bạn import.

## Giới hạn hiện tại

- Thư viện giai đoạn `0.x`; API Skill Engine có thể còn thay đổi trước 1.0.
- Chất lượng port bằng AI mới chỉ được chạy với mock cố định. Hãy duyệt bản port thật trước khi kích hoạt.
- Phát hiện yêu cầu runtime và injection là heuristic; bảo đảm cấu trúc đến từ registry capability và permission policy.
- Nguồn remote hiện chỉ có GitHub. Filesystem store nguyên tử theo từng bản ghi nhưng không khóa giữa nhiều process.
- Profile bảo mật là kiểm soát hợp tác, không cách ly mạng. Chỉ OpenCode 2.5.1 và Antigravity CLI 1.5.32, 1.6.0, 1.6.1 và 1.6.2 được xác minh; kiểm thử bảo mật hiện mới trên Windows 10, Node.js 22.

## Tài liệu

[Mô hình bảo mật](docs/SECURITY_MODEL.md) · [Permission](docs/PERMISSIONS.md) · [Nâng cấp từ 0.1.x](docs/MIGRATION_0.2.md) · [Skill Engine](docs/skill-engine.md) · [Hệ sinh thái Skill](docs/skill-ecosystem.md) · [Schema](docs/skill-schema.md) · [Bảo mật](docs/skill-security.md) · [Phiên bản](docs/skill-versioning.md) · [Nâng cấp lên 0.2.0](docs/skill-migration.md) · [Kiến trúc](docs/ARCHITECTURE.md) · [Public API](docs/PUBLIC_API.md). Bản tiếng Anh là README chính: [README.md](README.md).

## Giấy phép

MIT. Xem [LICENSE](LICENSE) và [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Skill bạn import giữ license riêng của nó.
