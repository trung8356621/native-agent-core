# Native Agent Core

[Tiếng Việt](README.vi.md)

**A reusable Node.js runtime for native AI agents**, extracted from a real-world SEO automation application.

Build agent-powered applications without duplicating provider integrations, session management, MCP configuration, and permission handling.

[![CI](https://github.com/trung8356621/native-agent-core/actions/workflows/ci.yml/badge.svg)](https://github.com/trung8356621/native-agent-core/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Package](https://img.shields.io/badge/package-0.1.1-informational)](package.json)
[![npm publish](https://img.shields.io/badge/npm-not%20published-lightgrey)](package.json)

## What problem does it solve?

Native agent CLIs each bring their own process model, login flow, session protocol, and tool permission prompts. Applications that embed those CLIs tend to copy the same glue: start the provider, stream events, cancel a turn, register MCP servers, and deny unsafe tools by default.

Native Agent Core keeps that runtime in one library. The host application still owns prompts, product tools, storage, and UI.

## Key features

- `createAgent()` API for Node.js and Electron hosts
- ACP session orchestration: create, stream, cancel, resume, close
- Built-in adapters for OpenCode, Codex, Antigravity, and an experimental Responses API provider
- MCP server registration supplied by the consumer
- Default-deny permission policy
- Workspace and credential isolation per `appId`
- Mock ACP provider for local demos and tests, with no API key

## Architecture

```mermaid
flowchart LR
  App[Host application] --> API[createAgent]
  API --> Session[Session and events]
  API --> MCP[MCP registry]
  API --> Policy[Permission policy]
  API --> Providers[Provider adapters]
  Providers --> ACP[ACP proxy runtime]
  Providers --> APIAdapter[Responses API adapter]
  ACP --> CLI[Provider CLI]
  App --> Store[Host storage and credentials]
```

The library does not import Electron, product prompts, or consumer MCP tool names.

## Installation

Requires Node.js 20 or newer. The package is distributed from this public GitHub repository. It is not published to the npm registry (`private: true`).

```bash
npm install github:trung8356621/native-agent-core#v0.1.1
```

Pin a tag or commit. Installing from the public repository does not require GitHub authentication.

```json
{
  "dependencies": {
    "@trung8356621/native-agent-core": "github:trung8356621/native-agent-core#v0.1.1"
  }
}
```

## Quick start

The mock provider needs no API key and does not call a model.

```js
const path = require('node:path');
const { createAgent } = require('@trung8356621/native-agent-core');

async function main() {
  const agent = createAgent({
    appId: 'example-node',
    provider: 'mock-acp',
    workspace: path.join(__dirname, '.workspace'),
    mockAgentPath: path.join(__dirname, 'node_modules', '@trung8356621', 'native-agent-core', 'examples', 'shared', 'fake-acp-agent.js'),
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

main();
```

From a clone of this repository:

```bash
npm install
npm test
node examples/node-basic/index.js
node examples/streaming/index.js
node examples/cancel/index.js
```

Mock output looks like a streamed local reply and a final status. It is not a provider model response.

## Provider capability matrix

| Provider | Status | Runtime | MCP | Notes |
|---|---|---|---|---|
| `opencode` | Implemented, security opt-in | ACP | HTTP when the runtime advertises it | Free models by default. No paid fallback |
| `openai-codex` | Implemented, security opt-in | ACP | HTTP when the runtime advertises it | ChatGPT login only. API keys are not used |
| `google-antigravity` | Implemented, security opt-in | ACP | HTTP when the runtime advertises it | Windows 10 decoy check did not pass |
| `fosta` | Experimental | Responses API | Not supported | Consumer supplies the API key |
| `anthropic-claude-code` | Policy blocked | Not started | No | Discovery only |
| `mock-acp` | Test and demo | Fake ACP | HTTP | Not a real model |

Unknown capabilities stay `unknown`. The library does not claim a capability it has not verified.

This project is not affiliated with, endorsed by, or an official partner of OpenAI, Google, Anthropic, OpenCode, or other provider vendors.

## Node.js and Electron

`createAgent()` runs in plain Node.js. Electron is optional. The host can pass `safeStorage` from the main process through `createSafeStorageCredentialStore`. See [Electron integration](docs/ELECTRON_INTEGRATION.md) and `examples/electron-host`.

## MCP and permissions

```js
const { createAgent, permission } = require('@trung8356621/native-agent-core');

createAgent({
  appId: 'example-app',
  mcpServers: [{ type: 'http', name: 'demo', url: 'https://example.test/mcp', headers: [] }],
  permissionPolicy: { allowedTools: ['demo.echo'], serverNames: ['demo'], autoAllowTools: false },
});

permission.decidePermission(
  { toolCall: { title: 'run_command', kind: 'execute' }, options: [{ optionId: 'r', kind: 'reject_once' }] },
  { allowedTools: ['demo.echo'], autoAllowTools: true },
);
```

Default transport is HTTP. Stdio stays disabled unless the host enables it. Tools outside the allowlist, shell, write, delete, move, and fetch are denied. See `examples/custom-mcp` and `examples/permission`.

## Extraction case study

The runtime started inside a desktop SEO automation app. Provider process management, ACP sessions, MCP wiring, and permission checks lived next to product UI and prompts. Native Agent Core extracts the reusable runtime so another Node.js or Electron app can depend on one implementation.

The SEO application remains a consumer. Its prompts, skills, site data, and business rules are not part of this repository.

## Current limitations

- Early `0.1.x` library for embedding in a host application
- No automatic retry for mutating tool calls
- Experimental Responses API provider does not stream or resume durable sessions
- Stdio MCP is off by default
- Claude Code remains policy-blocked
- Provider CLIs, logins, and quotas stay outside this library
- Other desktop apps are not integrated yet

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Public API](docs/PUBLIC_API.md)
- [Providers](docs/PROVIDERS.md)
- [Session lifecycle](docs/SESSION_LIFECYCLE.md)
- [MCP](docs/MCP_INTEGRATION.md)
- [Permissions](docs/PERMISSION_POLICY.md)
- [Storage and credentials](docs/STORAGE_AND_CREDENTIALS.md)
- [Mock terminal demo](docs/DEMO.md)
- [Testing](docs/TESTING.md)
- [Vietnamese README](README.vi.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Changes should keep the CommonJS API, add mock tests, and avoid real provider calls.

## Roadmap

- Additional consumer adapters outside this repository
- Stdio MCP when a runtime and host policy both allow it
- Stronger type coverage for the public API

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
