# Portfolio case study: Native Agent Core

## Problem

A desktop SEO automation app had grown its own native-agent runtime: provider discovery, ACP sessions, MCP registration, permission checks, and credential filtering. That runtime was useful beyond the SEO product, but it lived beside product UI, prompts, and site workflows. Reusing it in another Node.js or Electron app would have meant copying the same provider glue.

## Architecture

Native Agent Core is a CommonJS Node.js library. The public entry point is `createAgent()`. The host supplies `appId`, workspace, storage, credentials, MCP servers, and permission policy. The library owns provider adapters, session lifecycle, event normalization, and default-deny decisions.

Product prompts, SEO MCP tools, SQLite, and Electron IPC stay in the consumer.

## Engineering decisions

- Extract the existing runtime instead of rewriting provider behavior.
- Keep Electron out of the core. The host may pass `safeStorage`.
- Keep Claude Code policy-blocked.
- Keep paid API keys out of ACP child environments, with no automatic fallback from a free model path to a paid path.
- Leave unknown provider capabilities as `unknown`.
- Pin consumers to a Git tag or commit. Do not depend on a machine-local folder.

## Implementation

The library exposes session create, stream, cancel, resume, and close. Built-in adapters cover OpenCode ACP, Codex ACP and Antigravity ACP. Direct LLM API integrations are left to the host application. A mock ACP agent supports tests and demos without a network call.

Desktop keeps thin adapters so existing tests and IPC contracts continue to load the extracted modules.

## Security considerations

- Default permission is deny.
- Shell, write, delete, move, and fetch stay blocked unless a host policy explicitly changes that boundary.
- MCP authorization headers are redacted in registry output.
- Consumer prompts and product credentials are not stored in the library repository.
- Public source was reviewed for secrets, local machine paths, and consumer business logic before the GitHub repository was shared.

## Migration strategy

The desktop app was moved from an in-tree runtime to a version-pinned Git dependency. User data, provider login state, and conversation history stay in the operating-system application data directory, independent of the source checkout path.

## Testing evidence

Library tests use a fake ACP agent. They cover session streaming, cancellation, permission ask/deny, MCP registration, and workspace isolation.

Desktop regression was recorded at 445 passing tests before and immediately after the extraction. A later workspace verification should re-run that suite and report the actual count if new Desktop tests were added.

## Results

- Provider runtime is a standalone library with a public GitHub repository.
- The desktop consumer can install a pinned Git revision.
- Mock demos run without provider credentials.
- SEO prompts and business rules remain outside the library.

No adoption, download, star, or production benchmark numbers are claimed.

## Limitations

- Early `0.1.x` API.
- Not a hosted multi-tenant agent platform.
- Provider CLIs, accounts, and quotas remain external.
- Stdio MCP is disabled by default.
- Other planned consumers are not integrated.

## Future improvements

- Broader TypeScript coverage for the public API.
- Additional host adapters maintained in their own repositories.
- Stdio MCP only when both the provider runtime and the host policy allow it.
