# Migration: the `fosta` Responses API provider was removed (0.2.0)

**Breaking change.** Native Agent Core 0.2.0 no longer ships the experimental `fosta` provider or its OpenAI-compatible Responses API adapter.

Native Agent Core focuses on integrating native AI agent runtimes into applications, including session orchestration, MCP, permission management and portable AI skills. Direct LLM API integrations belong to the host application's provider infrastructure.

## What was removed

| Removed | Replacement |
|---|---|
| Built-in provider id `fosta` (`kind: 'api'`) | None in the library. Implement it in the host application |
| Export `OpenAiResponsesConnection` (`src/api/openai-responses-connection.js`) | None. Use your own HTTP client or the vendor SDK |
| Settings `fostaBaseUrl`, `fostaModel` read by the provider | Keep them in the host's own settings |
| Credential lookup `credentials.get('fosta')` by the built-in registry | The credential store itself is unchanged; the library simply no longer reads that entry |
| `FOSTA_API_KEY` placeholder in `.env.example` | — |

Nothing else changed: the ACP runtime, the OpenCode, Codex and Antigravity adapters, MCP registration, the permission policy, storage and credential adapters, and the Skill Engine keep their APIs.

## What to do

1. Remove `'fosta'` from any provider id list, default provider setting or UI the host builds from `listProviders()`. A stored default of `'fosta'` now resolves to an unknown provider; fall back to another provider or ask the user.
2. If the host still needs a direct LLM API provider, register it from the host with `createAgent({ providers: [...] })` or `agent.registerProvider()` (see `examples/custom-provider`), backed by the host's own HTTP client and credential handling.
3. Do not delete credentials users already saved. The library never deletes stored credentials; removing or migrating them is the host's decision.

## Why

The library's purpose is native agent runtimes (process, session, MCP, permissions, skills). A direct API client belongs to the host's provider infrastructure, where its keys, quotas, billing and data-handling rules already live.
