# Architecture

Native Agent Core là một package CommonJS.

- `src/core/agent.js`: public runtime `createAgent`
- `src/providers`: registry, status, model config, quota
- `src/acp`: ACP client, proxy process, embedded inputs
- `src/api`: Responses API adapter
- `src/mcp`: MCP registration
- `src/permission`: generic default-deny policy
- `src/storage`: in-memory stores
- `src/electron`: credential adapter, không import Electron
- `src/runtime`: executable discovery, env filter, process helpers

ACP proxy chạy trong child process để SDK và provider process không nằm cùng vòng đời với host khi host bị kill. Host gửi policy đã serialize và đường dẫn permission plugin tuyệt đối.

Consumer giữ business policy. Desktop SEO-OPS nạp plugin `seo-permission-plugin.js`.
