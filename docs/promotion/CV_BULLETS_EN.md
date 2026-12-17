# CV bullets

- Extracted a native-agent provider runtime from a working Electron SEO application into a reusable CommonJS Node.js library, keeping product prompts and business rules in the host app.
- Designed a `createAgent()` API that owns ACP session lifecycle, event streaming, cancellation, and resume while leaving storage, credentials, and MCP tools to the consumer.
- Implemented provider adapters with explicit capability states, including security opt-in for ACP runtimes and a policy block that prevents an unsupported provider from starting.
- Built a default-deny permission engine and MCP registry so host applications can allowlist tools without hard-coding product permissions into the shared runtime.
- Isolated workspaces and credentials per application id, and filtered paid-provider API keys out of child-process environments to avoid accidental paid fallbacks.
- Migrated the desktop consumer to a Git-pinned package dependency and preserved backward-compatible adapter modules so the existing desktop regression suite could keep running.
- Added mock ACP tests and examples that exercise streaming, cancellation, MCP registration, and permission decisions without calling a live model provider.
