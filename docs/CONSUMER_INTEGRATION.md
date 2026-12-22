# Consumer SDK guide

This guide is for developers who integrate Native Agent Core into an application that knows nothing about
the projects it was first built for. Everything below uses the package entry point only:
`require('@trung8356621/native-agent-core')`.

## 1. Install a pinned version

```bash
npm install github:trung8356621/native-agent-core#<commit-sha>
```

Pin a commit (or a tag once releases are published). Node.js 20 or newer. No native modules; Electron needs
no rebuild. Run the library in Node.js or in the Electron main process, never in a sandboxed renderer. Do not
hard-code absolute local paths in committed source.

## 2. Identity and isolation

| Concept | Where | Rule |
|---|---|---|
| Consumer identity | `appId` in `createAgent()`, `createPermissionEngine()`, `createSkillManager()` | One stable id per application. Private jobs, rule stores and skill namespaces are keyed by it. |
| User identity | Your application | Core does not authenticate your users. Scope storage per user with separate `runtimeDir`, rule stores and skill `namespace`s. |
| Workspace | `workspace` option | The folder sessions work in. Mandatory exclusions (`.env`, keys, credential stores) apply even inside it. |
| Runtime folder | `runtimeDir` | Private provider jobs, the Codex profile and sign-in helpers live here. Do not share it between applications. |

## 3. Providers and sign-in

```js
const nac = require('@trung8356621/native-agent-core');
const agent = nac.createAgent({ appId: 'my-app', workspace, runtimeDir, openExternal: (url) => shell.openExternal(url) });

const states = await agent.getProviderStates();          // four dimensions per provider, lightweight
agent.on('auth', (event) => ui.showAuthEvent(event));    // auth.browser_required, auth.device_code_required, …
const login = agent.beginLogin('opencode', { methodId: 'device' });
await login.result;
```

Details: [Authentication](AUTHENTICATION.md). Detect status at startup, but never start sign-in, open a
browser or read quota automatically; let the user start sign-in.

## 4. Provider and model selection

- Store the default provider, default model and last successful provider with `createProviderPreferences()`
  in your own settings storage, separate from business data.
- Let individual tasks request a provider through `resolveProviderPreference({ request: { providerId,
  candidates, allowFallback } })`. Fallback happens only with `allowFallback: true`.
- Pass the chosen model to `session.run({ model })`. Use ids from the session catalog
  (`session.configOptions`); CLI listings (`listModels()`) may use different ids (for example a suffix for
  the reasoning level).

## 5. Sessions, permissions and capabilities

```js
const engine = nac.createPermissionEngine({
  appId: 'my-app',
  profile: 'restricted',
  rules: [{ effect: 'allow', operations: ['file.read', 'directory.list', 'search'], resources: [`${workspace}/**`] }],
  onRequest: async (request) => askUser(request),       // { decision: 'allow' | 'deny', scope: 'once' | 'session' | 'persistent' }
});
const agent = nac.createAgent({
  appId: 'my-app', provider: 'google-antigravity', workspace, permissions: engine,
  mcpServers: [{ type: 'http', name: 'my-tools', url: 'http://127.0.0.1:7777/mcp' }],
  appTools: { 'my-tools/browser_snapshot': 'browser.snapshot' },   // "server/tool" → your capability id (operation 'app')
});
const session = await agent.createSession({ profile: 'restricted', externalRunId: jobId, budget: { maxTurns: 5, maxToolCalls: 40 } });
const turn = await session.run({ prompt, onEvent, signal, timeoutMs: 120000 });   // turn.outcome.status
```

- Default is deny. A tool request reaches `onRequest` only after provider restriction, profile and mandatory
  exclusions allowed it to be asked.
- Declare your own capabilities with `createCapabilityRegistry([{ id, description, permissions, satisfies }])`
  and match imported skills against them with `skills.resolveCapabilities()`. Agent-proposed mappings to
  mutating capabilities are flagged for review, never accepted silently.
- `session.cancel()` or an `AbortSignal` ends a turn with status `cancelled`. Work already dispatched to
  your MCP server is yours to stop: pass the same signal to its handler.
- Key `appTools` by `server/tool`. With more than one MCP server, bare tool names no longer map to a capability.
- `externalRunId`, budgets and `outcome`: see [RUN_CONTROL.md](RUN_CONTROL.md).
- Always call `session.close()` and `agent.shutdown()`. A standalone auth manager
  (`createProviderAuth()`) has `ownedProcesses()` and `shutdown()`.

## 6. Structured output

```js
const { value } = nac.parseStructuredOutput(turn.text, { schema });
```

Accepts raw JSON or a fenced JSON block. Schema violations throw `NativeAgentError` with code
`invalid_structured_output` and `details.issues`.

## 7. Errors

Every error Core raises has a stable `code` (and a legacy `kind`). Use `nac.errorInfo(err)` to get
`{ code, message, retryable, action }` with secrets redacted.

| Code | Meaning | Typical action |
|---|---|---|
| `auth_required`, `auth_expired` | Not signed in / session expired | Offer sign-in |
| `provider_unavailable`, `offline`, `not_installed`, `incompatible_version` | Provider cannot run | Show install or update guidance |
| `quota_exhausted`, `rate_limited` | Provider limit (not a logout) | Wait for reset or let the user choose another provider |
| `timeout`, `cancelled` | Turn or sign-in ended | Retry if the user wants |
| `permission_denied` | The permission engine refused | Explain; do not retry automatically |
| `unsupported_profile`, `security_blocked` | No verified profile for this use | Choose another provider or profile |
| `security_violation` | A turn broke the profile rules | Discard that turn's output |
| `invalid_structured_output` | Output does not match the schema | Ask again or report |
| `invalid_provider_config`, `invalid_config` | Bad options | Fix configuration |

The complete list is `nac.ERROR_CODES`.

## 8. Upgrading

Follow the [compatibility policy](COMPATIBILITY.md). Within contract version 1, upgrades are additive:
ignore unknown fields and events, handle errors by `code`, and run your own tests against the new pin before
switching. The synthetic consumers in `tests/compat/consumers/` show the patterns the contract protects.
