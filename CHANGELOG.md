# Changelog

## 0.1.1 — 2026-12-17

- Publish the library documentation in English, with a Vietnamese README.
- Add the MIT license and third-party notices.
- Add mock examples for streaming, cancellation, MCP registration, permissions, and Electron credential storage.
- Keep consumer-specific credential names out of the generic environment filter. Hosts can pass extra blocked names.
- Document public GitHub installation. The package remains unpublished on the npm registry.

## 0.1.0 — 2026-12-17

- Extract the provider runtime from the SEO-OPS Desktop Agent into a standalone Node.js library.
- Add the `createAgent` API for sessions, streaming, cancel, resume, MCP registration, and permission policy.
- Keep OpenCode ACP, Codex ACP, Antigravity, the experimental Responses API provider, and the policy-blocked Claude Code status.
- Leave SEO-OPS business logic in the consumer application.
