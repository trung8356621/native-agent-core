# Provider authentication

Native Agent Core lets a host application sign users in to native AI CLIs (Google Antigravity, OpenCode,
Codex) from its own graphical interface. The user never opens a terminal, types a command, picks a numbered
menu entry or copies a token when the provider offers a browser flow. The provider's own website keeps
handling passwords, OAuth consent, MFA and identity checks.

The authentication SDK is independent of Electron, React and any business domain. It runs in plain Node.js.

## Contents

- [Concepts](#concepts)
- [Quick start](#quick-start)
- [State model](#state-model)
- [Sign-in flow and events](#sign-in-flow-and-events)
- [Logout scopes: what affects the global CLI session](#logout-scopes)
- [Provider preferences and selection](#provider-preferences-and-selection)
- [How hidden CLI sign-in works](#how-hidden-cli-sign-in-works)
- [Security rules](#security-rules)
- [Testing without real accounts](#testing-without-real-accounts)
- [API reference](#api-reference)

## Concepts

| Term | Meaning |
|---|---|
| Adapter | Provider-specific knowledge: how to detect the CLI, read its sign-in state, start the official sign-in, log out, list models and read quota. Built-in adapters: `google-antigravity`, `opencode`, `openai-codex`, `anthropic-claude-code` (detection only, policy-blocked). |
| Manager | `ProviderAuthManager` (`createProviderAuth()`): runs adapters, enforces the rules (one sign-in per provider, URL validation, timeouts, confirmation for global logout), emits events. |
| Scope | Where a sign-in lives. `global`: shared with every application and terminal of the OS user (Antigravity keyring, OpenCode database). `application`: a profile owned by your application (Codex uses `CODEX_HOME` inside your runtime directory). |
| Support level | Each capability of each adapter is `verified`, `supported_unverified`, `unsupported`, `requires_user` or `needs_verification`. See [Providers](PROVIDERS.md#authentication-matrix). |

## Quick start

```js
const { createProviderAuth, buildBuiltinAuthAdapters } = require('@trung8356621/native-agent-core');

const auth = createProviderAuth({
  runtimeDir: '/path/to/app-data/runtime',          // required: private folders live here
  adapters: buildBuiltinAuthAdapters({ settings: () => ({}), runtimeDir: '/path/to/app-data/runtime' }),
  openExternal: (url) => shell.openExternal(url),   // only ever called with validated provider URLs
});

auth.on('auth', (event) => ui.update(event));        // see "Sign-in flow and events"

const health = await auth.getProviderHealth('opencode');   // lightweight: version + status command
if (health.authentication.status !== 'authenticated') {
  const methods = await auth.getAuthMethods('opencode');   // show only these in your UI
  const login = auth.beginLogin('opencode', { methodId: methods[0].id });
  const result = await login.result;                       // { outcome: 'authenticated' | 'method_required', status }
}
```

With `createAgent()` the same methods are available on the agent (`agent.getAuthStatus()`,
`agent.beginLogin()`, …) and `auth` events are re-emitted by the agent. Pass `openExternal`,
`authAdapters` and `includeAccountIdentifiers` to `createAgent()` to configure them.

## State model

`getProviderHealth(id)` returns four independent dimensions. Never collapse them into one flag.

| Dimension | Values | Notes |
|---|---|---|
| `installation.status` | `not_installed`, `installed`, `incompatible`, `update_available`, `unknown` | `compatibility`: `tested`, `untested`, `incompatible`, `unknown`. An untested version may still sign in; secured profiles re-verify the version before running. |
| `authentication.status` | `unknown`, `unauthenticated`, `authenticating`, `authenticated`, `expired`, `error` | `required: false` for providers usable without an account (OpenCode free models). `account.display` is masked (`j***@example.com`); the full identifier is returned only with `includeAccountIdentifiers: true`. |
| `availability.status` | `available`, `rate_limited`, `quota_exhausted`, `offline`, `unavailable`, `unknown` | Quota exhaustion is never reported as a logout. `unknown` means "not checked": quota is read only with `{ includeUsage: true }`. |
| `security.status` | `verified`, `restricted`, `unverified`, `blocked` | Signing in never changes this dimension. `restricted`: secured profiles are verified while the standard profile is gated. |

An installed CLI is not an authenticated account, and an authenticated account is not permission to run a
security-sensitive profile.

## Sign-in flow and events

```
beginLogin ─► auth.started
           ├─► auth.method_required        (several methods and none chosen: the host shows a picker)
           ├─► auth.browser_required       ({ url, display, opened: 'provider' | 'host' | 'not_opened' })
           ├─► auth.device_code_required   ({ userCode, verificationUri, display, transient: true })
           ├─► auth.waiting
           └─► auth.authenticated | auth.cancelled | auth.failed | auth.expired
```

Every event carries `providerId`, `loginId`, `at`. `auth.failed` carries a machine-readable `error`
(`{ code, message, retryable, action }`, already redacted). Typical codes: `timeout`, `cancelled`,
`unexpected_prompt`, `unsafe_url`, `login_in_progress`, `not_installed`, `incompatible_version`,
`policy_blocked`.

Host responsibilities:

1. Show only the methods returned by `getAuthMethods()`.
2. For `device_code_required`, display `userCode` and a button that opens the verification page. The code is
   transient: never store or log it.
3. Offer **Cancel** (`cancelLogin(loginId)`) during `waiting` and **Retry** after a failure.
4. After `auth.authenticated`, refresh models (`listModels()`) and restart any runtime that must pick up the
   new sign-in. The manager has already verified the sign-in with the provider's status command.

A global timeout (default 10 minutes, `loginTimeoutMs` or `timeoutMs` per call) ends any flow the user does not
finish. Only one sign-in per provider runs at a time (`login_in_progress`).

## Logout scopes

| Operation | API | Effect | Confirmation |
|---|---|---|---|
| Disconnect this application | `logout(id, { scope: 'application' })` | Application-scope providers (Codex): signs out the application profile only. Global-scope providers: nothing changes in the CLI; the host simply stops using it. | No |
| Sign out of the CLI on this computer | `logout(id, { scope: 'global', confirmGlobal: true })` | Runs the provider's own logout. **Every application and terminal of this OS user that uses the CLI must sign in again.** | Required: without `confirmGlobal: true` the call fails with `confirmation_required` |
| Revoke the authorization | not automated | Done on the provider's account page (for example Google account permissions). Reported as `unsupported` with guidance. | — |
| Switch the active account | `switchAccount(id, credentialId, { confirmGlobal: true })` | OpenCode only: changes the active credential for every user of the CLI. | Required for global scope |

Operations that affect the global CLI session:

- Antigravity: `beginLogin` (writes the OS keyring sign-in used by every `agy`), `logout` with `scope: 'global'`.
- OpenCode: `beginLogin` (adds a credential to the shared OpenCode database), `logout` with `scope: 'global'`, `switchAccount`.
- Codex: none. Sign-in and logout use the application's own `CODEX_HOME` profile.

## Provider preferences and selection

```js
const { createProviderPreferences, resolveProviderPreference } = require('@trung8356621/native-agent-core');
const prefs = createProviderPreferences({ get: () => store.read(), set: (v) => store.write(v) });
await prefs.setDefaultProvider('google-antigravity');
await prefs.setDefaultModel('google-antigravity', 'gemini-4-neon');

const states = await auth.getProviderStates();
const choice = resolveProviderPreference({
  request: { providerId: task.providerId, candidates: ['google-antigravity', 'opencode'], allowFallback: false },
  preferences: await prefs.get(),
  states,
});
// → { providerId, model, reason, skipped: [...] } or throws NativeAgentError (auth_required, quota_exhausted, …)
```

Fallback to another provider happens only when the request sets `allowFallback: true`, and the result lists
every skipped provider with its reason. Core never falls back to a paid model on its own.

## How hidden CLI sign-in works

1. **Official programmatic interface first.** Antigravity signs in through its ACP `authenticate` method
   (`oauth-personal`), in a hidden `agy acp` process with a private configuration folder. The CLI opens the
   Google page itself.
2. **Official device or browser flow next.** OpenCode (`auth login opencode --method device --standalone`)
   and Codex (`login --device-auth`, `login`) are run with explicit arguments, so no menu is ever shown.
3. **Line guard.** Every output line is matched against the lines the flow is known to print. A line that
   looks like a question or a menu and is not known fails the flow with `unexpected_prompt`: Core never types
   an answer, never sends numeric keystrokes, and never guesses. A provider update that changes the flow
   therefore fails safely and visibly.
4. **Process hygiene.** Absolute executables only (no `.cmd`, `.bat`, `.ps1`, no shell), `windowsHide: true`,
   stdin closed, timeouts, cancellation, ownership tracking, and `taskkill /T /F` only for process trees Core
   started (`ownedProcesses()`).

No PTY dependency is used. The supported providers all offer a non-interactive path, so the optional PTY
adapter described in the design was not needed.

## Security rules

- Passwords, OTP and MFA codes are never requested or captured; they stay on the provider's website.
- URLs from CLI output are validated before `openExternal` is called: `https:` only, no user info, no IP
  literal, port 443, host allowlisted per provider (`accounts.google.com`, `antigravity.google`,
  `opencode.ai`, `auth.openai.com`, `chatgpt.com`). Anything else ends the flow with `unsafe_url`.
- Device codes and sign-in URLs are delivered to the host in memory, marked `transient`, and never written by
  Core to disk or logs. `redactAuthText()` removes query strings, codes, e-mail addresses and the home folder
  from diagnostics.
- Refresh tokens, cookies and provider databases are never read or copied. Account details come only from the
  provider's own status output.
- Signing in never grants a tool permission and never changes the security dimension.
- Provider API keys are removed from the environment of sign-in processes.

## Testing without real accounts

`mockAuthAdapter({ providerId, home, scenario })` runs a real hidden child process (a simulated CLI) with the
scenarios `ok`, `slow`, `never`, `unexpected_prompt`, `fail`, `expired`, `quota`, `unauthenticated`. It
exercises the same process runner, guard, timeout and cancellation code as the real adapters. Its URLs use
the reserved `example.test` domain.

## API reference

| Method | Returns | Notes |
|---|---|---|
| `detectProvider(id, { refresh })` | installation view | `--version` only |
| `getProviderVersion(id)` | `string \| null` | |
| `getAuthStatus(id, { refresh })` | authentication view | cached 60 s (`statusTtlMs`) |
| `refreshAuthStatus(id)` | authentication view | bypasses the cache |
| `getAuthMethods(id)` | `AuthMethod[]` | only real methods |
| `beginLogin(id, { methodId, timeoutMs })` | `{ id, providerId, result }` | `result` resolves with the outcome or rejects with `NativeAgentError` |
| `cancelLogin(loginIdOrProviderId)` | `boolean` | |
| `logout(id, { scope, confirmGlobal, credentialId })` | `{ scope, changed, note? }` | |
| `listAccounts(id)` / `switchAccount(id, credentialId, opts)` | | OpenCode only |
| `listModels(id)` | `{ supported, models }` | CLI listing, no inference |
| `getUsageStatus(id)` | quota groups | Antigravity only, no inference |
| `getProviderHealth(id, { refresh, includeUsage })` | four dimensions + capabilities + execution modes | |
| `getProviderStates({ concurrency })` | health per provider | one slow provider does not block others |
| `getCompatibilityMatrix()` | rows per adapter | support level per capability |
| `describeExecutionModes(id)` | normal / restricted / skillPorting / anonymous | which sign-in each mode uses |
| `shutdown()` | | cancels sign-ins and stops owned processes |
