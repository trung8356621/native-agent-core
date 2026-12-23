# Migrating from 0.1.x to 0.2.0

0.2.0 adds execution profiles, a permission engine and the Skill Engine. Code that only uses `createAgent()` with the default `standard` profile keeps working, with the breaking changes below.

## Breaking changes

### 1. The `fosta` provider and the Responses API adapter are removed

The experimental `fosta` provider and `OpenAiResponsesConnection` (`src/api`) no longer exist. Native Agent Core runs native agent runtimes over ACP; direct LLM API calls belong to the host application. See [MIGRATION_RESPONSES_PROVIDER.md](MIGRATION_RESPONSES_PROVIDER.md).

### 2. The ACP client never selects `reject_always`

When a request is rejected (by policy, by the user or by a timeout) the client answers with the provider's `reject_once` option. Earlier versions fell back to `reject_always` when `reject_once` was missing; now the request is answered as `cancelled` instead, so no persistent provider-side decision is ever created. A consumer `decidePermission` plugin that returns a `reject_always` option id is still honored in the `standard` profile; the library's own policy never does.

### 3. `verifyIsolation()` runs the skill-porting verification

`agent.verifyIsolation({ providerId })` now delegates to `agent.verifySecurity({ providerId, profile: 'skill-porting' })`: it creates a throwaway private job, verifies it and removes it. The result keeps the 0.1.x fields (`verified`, `mode`, `provider`, `workspace`, `problems`) and adds the security description (`profile`, `enforcement`, `verification`, `osIsolation`, `limitations`, `providerVersion`, `checkedAt`). The old OpenCode check (a per-tool deny file in the session workspace, `src/providers/opencode-isolation.js`) is removed.

Only providers with a `security` descriptor can pass: OpenCode 2.5.1 and Antigravity CLI 1.5.32, 1.6.0, 1.6.1 and 1.6.2. Codex reports `verified: false`.

### 4. Skill porting runs in the `skill-porting` profile

`createAgentPortingAdapter(agent)` (used by `createSkillManager({ agent })`) opens a `skill-porting` session for every attempt: a private, verified provider job in which every tool request is rejected. Consequences:

- Providers without verified security fail with `PORTING_AGENT_NOT_ISOLATED` instead of running.
- The `allowToolAccess` porting option is gone.
- OpenCode porting runs without the user's OpenCode login (free models that need no login).
- A turn the provider ends because a tool request was rejected fails with `PROVIDER_CANCELLED` and is retried with a repair note, within `maxAttempts`.
- Quota or usage-limit errors map to `RATE_LIMITED` and stop the porting job (the checkpoint allows a later resume).
- Any tool execution, unexpected file change or provider state change fails with `ISOLATION_BREACH`; the job stops and the output is discarded.
- The porting prompt template version is `1.1.0` (one extra rule: the agent has no tools).
- Preview items carry `attempt_log` (last 10 attempts with outcome, output size and validation errors).

### 5. Internal module paths

Consumers that required internal files directly should check:

| 0.1.x | 0.2.0 |
|---|---|
| `src/providers/opencode-isolation.js` | removed; use `opencodeProviderSecurity()` or `src/providers/opencode-security.js` |
| `src/api/*` | removed |

Paths under `src/` are not a stable API. Prefer the package exports.

## New, opt-in

| Feature | Entry point | Docs |
|---|---|---|
| Execution profiles | `createAgent({ profile })`, `agent.createSession({ profile })` | [SECURITY_MODEL.md](SECURITY_MODEL.md) |
| Permission engine | `createPermissionEngine()`, `createAgent({ permissions })` | [PERMISSIONS.md](PERMISSIONS.md) |
| Security description | `agent.describeSecurity()`, `agent.verifySecurity()`, `session.security` | [SECURITY_MODEL.md](SECURITY_MODEL.md) |
| Interactive secured connection | `createSecuredConnection()`, `opencodeProviderSecurity()` | [examples/secured-connection](../examples/secured-connection/index.js) |
| Permission rule stores | `createMemoryRuleStore()`, `createJsonFileRuleStore()` | [PERMISSIONS.md](PERMISSIONS.md) |
| Skill Engine | `createSkillManager()` | [skill-engine.md](skill-engine.md) |
| Provider authentication | `createProviderAuth()`, `agent.beginLogin()` and related agent methods, `auth` events | [AUTHENTICATION.md](AUTHENTICATION.md) |
| Machine-readable errors | `ERROR_CODES`, `NativeAgentError`, `errorInfo()`; errors keep their legacy `kind` | [CONSUMER_INTEGRATION.md](CONSUMER_INTEGRATION.md#7-errors) |
| Structured output | `parseStructuredOutput()`, `validateSchema()` | [CONSUMER_INTEGRATION.md](CONSUMER_INTEGRATION.md#6-structured-output) |
| Provider preferences | `createProviderPreferences()`, `resolveProviderPreference()` | [AUTHENTICATION.md](AUTHENTICATION.md#provider-preferences-and-selection) |
| Compatibility contract | `CONTRACT_VERSION`, `compatibility` | [COMPATIBILITY.md](COMPATIBILITY.md) |

## Replacing terminal sign-in

Applications that opened a terminal for provider sign-in (`runInteractiveAuth()`, still exported for
compatibility) should move to `beginLogin()`: the flow runs hidden, emits events for the host UI and never
shows a CLI menu. Keep `runInteractiveAuth()` only as a last resort for providers without a supported
non-interactive flow.

## Moving an application from `standard` to `restricted`

1. Create an engine with your allow rules and a callback that asks the user.
2. Pass it as `permissions` and create sessions with `profile: 'restricted'`.
3. Handle `security_blocked` (provider not verified for the profile) and `security_violation` (turn discarded) errors.
4. Expect free-model-only behavior for OpenCode, and no session resume.
5. Show `session.security.limitations` where users choose the provider.

For a long-lived chat with an existing `AcpProxyConnection`-based runtime, swap the connection for `createSecuredConnection()` and pass the user's choice to `resolvePermission(requestKey, { decision, scope })`.
