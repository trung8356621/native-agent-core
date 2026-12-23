# Providers

| Provider | Runtime | `standard` | `skill-porting` / `restricted` |
|---|---|---|---|
| `opencode` | `opencode acp` | Shared runtime, user's OpenCode setup; free models by default, no paid fallback | Verified for OpenCode 2.5.1: private job, mandatory ask gate, no login (free models only) |
| `openai-codex` | `@agentclientprotocol/codex-acp` | ChatGPT login only; API keys removed from the environment | Unavailable (no verified permission gate) |
| `google-antigravity` | `agy acp` | Own environment, not the personal `~/.gemini`; security gate kept on Windows 10 | Verified for agy 1.5.32, 1.6.0, 1.6.1 and 1.6.2: private job, strict prompts, deny rules, tool hook and execution witness; existing sign-in (subscription quota) |
| `anthropic-claude-code` | not started | `policy_blocked`; PATH discovery only | Unavailable |
| `mock-acp` | fake ACP agent | Only when the consumer passes `mockAgentPath` | Test double (always verifies) |

No provider calls an LLM API directly; that belongs to the host application's provider infrastructure. See [MIGRATION_RESPONSES_PROVIDER.md](MIGRATION_RESPONSES_PROVIDER.md).

Model lists are not hard-coded. They come from the provider's `configOptions` when a session is created.

## Provider security descriptors

A provider supports secured profiles when it carries a `security` descriptor (`enforcement`, `profiles`, `testedVersions`, `mapper`, `isKnownTool`, `restriction`, `prepareJob`, `limitations`). `opencodeProviderSecurity({ resolveBinary })` and `antigravityProviderSecurity({ resolveBinary })` return the descriptors for applications with their own provider registry. Optional members: `providerRejected(event)` recognizes refusals the provider makes without a permission request, and a job's `inspectState()` may return `executed` (tools the provider itself recorded as run). A custom provider without a descriptor stays unavailable for `skill-porting` and `restricted`. See [SECURITY_MODEL.md](SECURITY_MODEL.md).

## Authentication matrix

Verified on Windows 10 with the CLI versions shown. Status labels: **verified** (exercised end to end),
**supported, not verified** (official mechanism, start of the flow observed, completion not exercised with a
real account), **unsupported** (the provider does not offer it), **requires user** (only the provider's
website can do it), **needs verification**.

| Capability | Google Antigravity (`agy` 1.6.0) | OpenCode (2.5.1) | Codex (0.178.0, bundled) | Claude Code |
|---|---|---|---|---|
| CLI detection, version | verified | verified | verified | detection only (not installed in tests) |
| Existing sign-in detection | verified (`agy login --status`) | verified (`auth list --format json`) | verified (`login status`, application profile) | policy-blocked |
| Account information | verified (masked e-mail) | verified (credential label, masked) | supported, not verified | — |
| Browser sign-in | supported, not verified (ACP `authenticate` `oauth-personal`; the CLI opens Google) | unsupported (device flow only without a TTY) | supported, not verified (`codex login`) | needs verification |
| Device code | unsupported | supported, not verified (`auth login opencode --method device`) | supported, not verified (`login --device-auth`) | needs verification |
| Account selection / switch | requires user (sign in again with another Google account) | supported, not verified (`auth switch` with explicit credential id) | requires user (sign in again) | — |
| Logout | supported, not verified (global `agy logout`; not run, to keep the owner's account signed in) | supported, not verified (global, by credential id) | supported, not verified (application profile only) | — |
| Revocation | requires user (Google account permissions) | requires user | requires user | — |
| Cancel / timeout | verified (owned process tree) | verified | verified | — |
| Headless (no terminal, no menu) | yes | yes | yes | — |
| Model listing | verified (`agy models`, no inference) | verified (`models`) | session catalog only | — |
| Quota visibility | verified (`agy usage --json`, no inference) | unsupported | unsupported | — |
| Auth scope | global (OS keyring) | global (OpenCode database) | application (`CODEX_HOME` in `runtimeDir`) | — |

Secured execution and sign-in:

| Mode | Antigravity | OpenCode | Codex |
|---|---|---|---|
| Normal | personal sign-in | personal setup and sign-in | application profile |
| Restricted / skill-porting | personal sign-in inside a private verified job (canary-verified on 1.5.32, 1.6.0, 1.6.1 and 1.6.2) | anonymous: the private job does not inherit sign-in, plugins, approvals or history (they share one database), so only free models | unavailable |
| Anonymous | unavailable | free models | unavailable |

The live table is available at runtime from `getCompatibilityMatrix()` and `describeExecutionModes()`.
