# Contributing

Native Agent Core is a public Node.js library for native agent runtimes.

1. Keep the runtime CommonJS and compatible with Node.js 20 or newer.
2. Do not add an Electron dependency to the core.
3. Do not add consumer prompts, product MCP tool names, or business workflows.
4. Add a mock test for any contract you change.
5. Run `npm test` and `npm run lint`.
6. Do not call a real provider, spend quota, or require credentials in tests.

Open an issue before a large API change. Security reports belong in [SECURITY.md](SECURITY.md), not in a public issue that contains a secret.
