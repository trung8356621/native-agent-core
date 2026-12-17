# Native Agent Core 0.1.1

Native Agent Core is a reusable Node.js runtime for native AI agents. It was extracted from a working SEO automation desktop app so other Node.js and Electron applications can reuse the same provider, session, MCP, and permission infrastructure.

## Included

- `createAgent()` for session create, stream, cancel, resume, and close
- ACP adapters for OpenCode, Codex, and Antigravity, behind the existing security opt-in
- Experimental Responses API adapter
- MCP registration supplied by the host
- Default-deny permission policy
- Mock ACP examples that need no API key

## Install

```bash
npm install github:trung8356621/native-agent-core#v0.1.1
```

The package is not published to the npm registry.

## Limits

Claude Code remains policy-blocked. Provider CLIs and logins stay outside the library. This release does not claim production hosting, provider partnership, or integrations that have not been built.
