# Native Agent Core

Native Agent Core là thư viện Node.js độc lập để chạy native agent provider, quản lý session, stream sự kiện, đăng ký MCP và áp dụng permission policy.

Thư viện được tách từ runtime đang chạy của SEO-OPS Desktop Agent. Consumer dùng chung implementation, không copy provider engine.

## Native Agent Core là gì?

Đây là runtime dùng chung cho các ứng dụng Node.js hoặc Electron cần gọi native agent:

- OpenCode ACP
- OpenAI Codex ACP
- Google Antigravity
- Fosta Responses API

Core không chứa nghiệp vụ SEO-OPS, RPA hay Zyvavu.

## Giải quyết vấn đề gì?

Trước đây Provider Runtime nằm trong SEO-OPS Desktop Agent. Mỗi ứng dụng khác muốn dùng cùng runtime sẽ phải copy code. Native Agent Core giữ một implementation, còn policy, prompt, MCP server và storage do từng ứng dụng cung cấp.

## Phạm vi trách nhiệm

Core chịu trách nhiệm:

- Khám phá executable và khởi động provider runtime
- Session, streaming, cancel, resume ở mức ACP/API
- Permission engine mặc định deny
- Đăng ký MCP server do consumer cung cấp
- Lọc environment credential trả phí
- Interface storage, credential, workspace

Core không chịu trách nhiệm:

- SEO-OPS backend, `site_id`, prompt SEO, skill SEO
- UI Electron, IPC, SQLite của Desktop
- Tự đăng nhập provider
- Tự fallback từ provider miễn phí sang provider trả phí
- Gọi model thật trong test

## Kiến trúc tổng thể

```mermaid
flowchart LR
  Consumer[Consumer app] --> API[createAgent]
  API --> Registry[Provider registry]
  API --> Session[Session and events]
  API --> MCP[MCP registry]
  API --> Policy[Permission policy]
  Registry --> ACP[ACP proxy runtime]
  Registry --> APIProvider[Responses API adapter]
  ACP --> CLI[Provider CLI]
  Consumer --> Storage[Storage and credentials]
```

## Node.js và môi trường hỗ trợ

- Node.js >= 20
- CommonJS
- Chạy được trong Node.js thuần
- Electron chỉ cần ở consumer adapter; core không import `electron`
- Windows, macOS, Linux theo khả năng của từng provider CLI

## Provider và capability

| Provider | Trạng thái | Runtime | MCP | Ghi chú |
|---|---|---|---|---|
| `opencode` | Implemented, security opt-in | ACP | HTTP khi runtime quảng bá | Mặc định free-only, không paid fallback |
| `openai-codex` | Implemented, security opt-in | ACP | HTTP khi runtime quảng bá | Chỉ ChatGPT login, không API key |
| `google-antigravity` | Implemented, security opt-in | ACP | HTTP khi runtime quảng bá | Windows 10 chưa qua decoy test |
| `fosta` | Implemented, experimental | Responses API | Không hỗ trợ | Cần API key do consumer cung cấp |
| `anthropic-claude-code` | Policy blocked | Chưa chạy | Không | Không tự mở khóa |
| `mock-acp` | Test/dev | ACP giả | HTTP | Không phải model thật |

Capability chưa xác minh được ghi `unknown`. Core không tự khai báo supported.

## Cài đặt

Local development:

```bash
npm install ../native-agent-core
```

GitHub private repository, sau khi máy đã có quyền đọc repo:

```bash
npm install github:trung8356621/native-agent-core#v0.1.0
```

Pin version. Không commit token vào `package.json` hoặc `.npmrc`.

Rollback: cài lại tag hoặc commit trước đó.

## Quick Start với mock provider

```js
const path = require('node:path');
const { createAgent } = require('@trung8356621/native-agent-core');

async function main() {
  const agent = createAgent({
    appId: 'example-node',
    provider: 'mock-acp',
    workspace: path.join(__dirname, '.workspace'),
    mockAgentPath: path.join(__dirname, 'fake-acp-agent.js'),
    permissionPolicy: { allowedTools: [], autoAllowTools: false },
  });
  const session = await agent.createSession();
  const result = await session.run({
    prompt: 'hello',
    onEvent: (event) => {
      if (event.type === 'message.delta') process.stdout.write(event.event.text || '');
    },
  });
  console.log(result.status);
  await session.close();
  await agent.shutdown();
}
```

Xem `examples/node-basic`.

## OpenCode

Consumer truyền `provider: 'opencode'` và đường dẫn CLI qua settings `opencodePath` nếu cần. Core tìm binary, không tự login, không đưa API key của provider khác vào environment. Model catalog lấy từ `configOptions` của runtime, không hard-code.

## Codex

Consumer truyền `provider: 'openai-codex'`. Auth method được hỗ trợ là ChatGPT. Core từ chối API key và gateway. Profile Codex nằm trong `runtimeDir/codex-profile` do consumer chọn.

## Antigravity

Consumer truyền `provider: 'google-antigravity'`. Core tạo environment riêng bằng `prepareAgyEnvironment`. SEO-OPS Desktop giữ `appDataDir = seo-ops-desktop` để không làm mất profile hiện tại.

## API provider

Fosta dùng OpenAI-compatible Responses API. MCP và tool call không được hỗ trợ. Key lấy từ `credentials.get('fosta')`. Test connection chỉ chạy khi consumer gọi, không chạy trong unit test của core.

## Workspace

Mỗi agent có `appId` và `workspace` riêng. Session ACP chạy với `cwd` là workspace đó. Không dùng workspace mặc định của SEO-OPS.

## Session

```js
const session = await agent.createSession();
await session.run({ prompt, onEvent, signal });
await session.close();
```

Resume: `agent.createSession({ resumeSessionId })`.

## Stream, cancel, resume

`onEvent` nhận event đã chuẩn hóa. `session.cancel()` hoặc `AbortSignal` hủy lượt đang stream. Resume dùng provider session id đã lưu, nếu runtime hỗ trợ.

## MCP

```js
createAgent({
  appId: 'rpa',
  mcpServers: [{ type: 'http', name: 'rpa', url: 'https://example.test/mcp', headers: [] }],
  permissionPolicy: { allowedTools: ['rpa.observe'], serverNames: ['rpa'], autoAllowTools: false },
});
```

Mặc định chỉ HTTP. Stdio bị từ chối trừ khi consumer bật transport đó. Core không hard-code tool SEO-OPS.

## Permission policy

- Tool không nằm trong allowlist: deny
- Shell, write, delete, move, fetch: deny
- `autoAllowTools: true`: allow once cho tool đã allowlist
- Ngược lại: ask consumer
- Hết thời gian chờ: deny

## Electron

Dùng `createSafeStorageCredentialStore` và truyền `safeStorage` từ main process. Xem `docs/ELECTRON_INTEGRATION.md`.

## Node.js thuần

`createAgent` không cần Electron, BrowserWindow hay `app.getPath`.

## Provider mới

Implement `id`, `kind`, `availability`, `detect`, `connect`. Capability chưa biết để `unknown`. Đăng ký bằng `providers` hoặc `agent.registerProvider`.

## Test

```bash
npm test
npm run lint
```

Test dùng fake ACP agent. Không gọi provider thật.

## Troubleshooting

- `not_installed`: chưa thấy CLI hoặc `@agentclientprotocol/codex-acp`
- `security_blocked`: cần opt-in đúng finding id của consumer
- `policy_blocked`: Claude Code vẫn bị chặn
- `auth_required`: thiếu login hoặc API key
- MCP HTTP bị từ chối: runtime không quảng bá `mcpCapabilities.http`

## Versioning

Semver. Bản đầu `0.1.0`. Public API là `createAgent` và các export trong `src/index.js`.

## Hạn chế hiện tại

- Chưa có retry tự động cho tool mutation
- Fosta không stream và không resume bền vững
- Stdio MCP chưa bật mặc định
- RPA và Zyvavu chưa tích hợp
- Security gate của ACP provider vẫn giữ nguyên như Desktop

## Roadmap

- Consumer adapter cho RPA và Zyvavu
- Stdio MCP khi runtime và policy cho phép
- Private registry nếu Owner chọn

Tài liệu chi tiết nằm trong `docs/`.
