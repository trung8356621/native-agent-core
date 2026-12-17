# Architecture

Native Agent Core là một package CommonJS.

- `src/core/agent.js`: public runtime `createAgent`
- `src/providers`: registry, status, model config, quota, OpenCode no-tools isolation check
- `src/acp`: ACP client, proxy process, embedded inputs
- `src/mcp`: MCP registration
- `src/permission`: generic default-deny policy
- `src/storage`: in-memory stores
- `src/electron`: credential adapter, không import Electron
- `src/runtime`: executable discovery, env filter, process helpers

ACP proxy chạy trong child process để SDK và provider process không nằm cùng vòng đời với host khi host bị kill. Host gửi policy đã serialize và đường dẫn permission plugin tuyệt đối.

Consumer giữ business policy. Desktop SEO-OPS nạp plugin `seo-permission-plugin.js`.

## Skill Engine (0.2.0)

`src/skills` là module tùy chọn, chỉ chạy khi host gọi `createSkillManager()`. Không import Electron, `child_process`, `vm` hay `worker_threads` (lint kiểm tra).

- `sources.js`: import GitHub (API + raw, pin commit, kiểm tra blob sha) và thư mục local; giới hạn, chặn traversal/symlink
- `discovery.js`, `frontmatter.js`, `license.js`: catalog Skill, reference, agent definition, yêu cầu runtime, license
- `capabilities.js`: registry capability của host và resolver
- `porter.js`, `mock-agent.js`, `schema.js`, `validator.js`: prompt porting, gọi Agent qua `createAgent()`, kiểm tra kết quả
- `manager.js`: job, preview, kích hoạt, version, rollback, cập nhật, customization, workflow
- `updates.js`, `context.js`, `store.js`: diff, context builder theo budget, store in-memory và filesystem

Chi tiết: [skill-engine.md](skill-engine.md).
