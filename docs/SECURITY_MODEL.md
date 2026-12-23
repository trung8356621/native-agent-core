# Security model

Native Agent Core runs native AI agent runtimes (OpenCode, Codex, Antigravity) as child processes and talks to them over the Agent Client Protocol (ACP). Since 0.2.0 the library can run a provider under an **execution profile** that controls which tools the provider may use.

This page describes what the library enforces, how, and where the limits are. Read it before you rely on a profile for untrusted input.

## Summary

| | `skill-porting` | `restricted` | `standard` |
|---|---|---|---|
| Purpose | Convert untrusted skill sources with an AI agent | Interactive assistants with tools under host control | 0.1.x behavior |
| Tools | None: every tool request is rejected | Decided per request by the permission engine | Provider's own rules plus the legacy ACP policy |
| Shell | Rejected | Rejected | Provider decides |
| Host callback | Never | Unknown requests only | ACP policy |
| Persistent ("always") decisions | No | Yes, stored by the application | Provider-native |
| Provider job | Private, verified, removed after use | Private, verified, removed after use | Shared runtime with the user's provider setup |
| Provider login | OpenCode: not used (free models only). Antigravity: the existing sign-in, found by agy itself | Same as `skill-porting` | User's login |
| Verified providers | OpenCode 2.5.1, Antigravity CLI 1.5.32, 1.6.0, 1.6.1 and 1.6.2 | OpenCode 2.5.1, Antigravity CLI 1.5.32, 1.6.0, 1.6.1 and 1.6.2 | Any |
| OS isolation | No | No | No |

`describeSecurity()`, `verifySecurity()`, `session.security` and `SecuredConnection.describeSecurity()` return this information in machine-readable form, including `osIsolation: false` and the list of limitations.

## Enforcement is cooperative

The provider process itself decides to ask for permission before it uses a tool. The library configures the provider so that it must ask, answers every request, and checks afterwards that nothing ran without an allowed request. It does **not** run the provider in an OS sandbox, container, AppContainer or virtual machine. A provider bug, a provider version that ignores its configuration, or a tool the provider runs without asking can still touch the machine with the user's rights. The library detects such cases after the fact where it can (see [Detection](#detection)) and discards the result, but it cannot prevent them.

Do not describe a secured profile as a sandbox, and do not use it as the only boundary for hostile code.

## Two layers

```mermaid
flowchart LR
  P[Provider permission request] --> A
  subgraph A[Layer A - provider security, in Core]
    A1[Mandatory provider config] --> A2[Denied provider tools]
    A2 --> A3[Profile]
    A3 --> A4[Mandatory exclusions]
  end
  A --> B
  subgraph B[Layer B - application permissions]
    B1[Exclusion rules] --> B2[Allow rules and saved decisions]
    B2 --> B3[Host callback]
  end
  B --> D{Decision}
  D -->|allow| R[allow_once]
  D -->|reject| X[reject_once]
```

- **Layer A** belongs to the library and the provider adapter. Applications cannot relax it. It covers the mandatory provider configuration, provider tools that must never run, the profile, and the mandatory sensitive-file exclusions.
- **Layer B** belongs to the application: its own exclusions, allow rules, saved decisions and the callback that asks the user. An application rule never overrides a Layer A rejection, and an allowlisted workspace does not make `.env` or a private key readable.

The order of evaluation is fixed:

1. provider restriction (denied tools, requests that cannot be rejected safely),
2. profile (for example: shell is never available in `restricted`),
3. exclusions (mandatory sensitive files first, then application exclusions),
4. allow rules, session grants and stored decisions,
5. unknown → host callback, or reject.

Unknown requests are rejected without asking when the run is in the background, when no callback is registered, when the callback throws, returns nothing or times out, or when a resource cannot be verified. See [PERMISSIONS.md](PERMISSIONS.md).

## Provider jobs (OpenCode)

A secured session or connection never uses the shared OpenCode runtime. It creates a private job:

```mermaid
sequenceDiagram
  participant App
  participant Core
  participant Job as Private job dir
  participant OC as opencode acp
  App->>Core: createSession({ profile }) / SecuredConnection.start()
  Core->>Job: HOME, APPDATA, XDG_*, TEMP under the job root
  Core->>Job: mandatory opencode.json (ask gate)
  Core->>OC: opencode --version / debug config / debug agents (private env)
  Core->>Core: verify version, config sources, effective permissions, state DB
  alt verification fails
    Core->>Job: remove
    Core-->>App: security_blocked
  else verified
    Core->>OC: spawn opencode acp (env allowlist, private state)
    OC-->>Core: session/request_permission
    Core->>Core: permission engine
    Core-->>OC: allow_once / reject_once
    App->>Core: close / stop
    Core->>Job: stop process, remove job
  end
```

What the job guarantees, and how it is checked:

| Property | Mechanism | Verification |
|---|---|---|
| Every tool asks before it runs | Mandatory config `{"permission": {"*": "ask", "execute": "deny", "automation_*": "deny", "opencode_*": "deny", "classify": "deny", "generate_*": "deny"}}` in the job's private global config | `opencode debug agents` must report `deny` for the deny probes and `ask` or `deny` for every other probe, for every agent |
| No inherited configuration, plugins, custom tools or MCP servers | Private `HOME`/`XDG_CONFIG_HOME`/`APPDATA`; workspace config checked | `opencode debug config` must load the mandatory document, no other document may set permissions, no plugin directories or tool keys |
| No saved "Always allow" from the user's OpenCode | Private data directory; Core never answers `allow_always` | The private `opencode.db` is inspected read-only before and after each turn (`permission`, `automation`, `job` tables) |
| No reuse of a running OpenCode server | Private state directories | The job has its own state; the user's OpenCode service is not reachable through it |
| No foreign credentials | Environment allowlist (`PATH`, system variables, locale, proxy and CA settings) | The user's OpenCode login is not copied; only models that need no login are offered |
| Tested provider | Version pinned to tested versions (2.5.1) | `opencode --version` |
| Cleanup | Job removed after success, failure, timeout and cancellation; stale jobs swept after 6 hours | `job.cleanup` / `job.cleanup_failed` events |

The user's real OpenCode configuration and database are never modified.

Consequence: secured OpenCode sessions run **without the user's OpenCode login**. Only the free models that OpenCode offers without login are available. This is deliberate: copying an authentication store into a job would hand the provider credentials the host cannot scope.

## Provider jobs (Antigravity)

Each secured Antigravity session runs `agy acp` in its own job:

| Control | How | Checked |
|---|---|---|
| Private configuration | `--gemini-dir <job>/gemini --app-data-dir native-agent --include-default-customizations=false --disable-telemetry`; private HOME, APPDATA, LOCALAPPDATA and TEMP; allowlisted environment without API keys | Mandatory files hashed before and after every turn |
| Sign-in | agy finds the existing Google sign-in in the operating system credential store. The library never reads, copies or moves credentials | — |
| Permission settings | `toolPermission: "strict"` (every tool action asks, including reads), `allowNonWorkspaceAccess: false`, `agentMode: ""`. `skill-porting` denies every resource type (`read_file`, `write_file`, `command`, `read_url`, `execute_url`, `download_url`, `mcp`); `restricted` denies `command`, `execute_url` and `download_url` | agy reports a refused call as `failed` with "Matches user-configured deny rule"; the adapter records that as a provider rejection |
| Tool hook | A `PreToolUse` hook denies every tool the profile does not allow by name. This covers tools with no permission resource (`schedule`, `manage_task`, subagents, image generation). In `restricted` it forces a one-time prompt (`force_ask`) for `read_file`, `write_file`, `edit_file` and `call_mcp_tool` | Hook decisions are logged per tool call |
| Execution witness | A `PostToolUse` hook records every tool that actually ran, with the ACP `toolCallId` | After each turn every recorded execution must match a host-approved call, otherwise `tool.unauthorized_execution` |
| Plugins and MCP | Built-in plugins disabled in the job, empty MCP configuration | Enabled plugins or new project state (where agy keeps saved grants) fail the turn |
| Project customization | `.agents` folders between the working directory and its repository root would add hooks, MCP servers or plugins | Verification fails if one exists |
| Version | Only tested versions are accepted (1.5.32, 1.6.0, 1.6.1, 1.6.2) | `agy --version` before every job |
| Cleanup | Job removed after success, failure, timeout and cancellation; stale jobs swept after 6 hours | `job.cleanup` events |

agy offers only one-time Allow and Deny over ACP. Persistent decisions are stored by the application (`restricted` profile), never by agy. Hooks fail open when the hook process itself crashes, so the hook is a second layer and a witness; the deny rules and strict prompts are the primary control. Secured Antigravity sessions consume the subscription quota of the signed-in account; no paid API is used.

agy updates itself in the background. After an update to a version that has not been tested, secured sessions fail verification and porting stops with `PORTING_AGENT_NOT_ISOLATED` until that version passes the canaries and is added to the tested list.

The terminal sandbox of agy needs Windows 11 24H2 or later. On older Windows, shell commands are blocked only by the deny rules and the hook.

## Detection

Each secured turn is monitored. The library correlates tool calls by their `toolCallId`; it does not use timing windows. In OpenCode an `in_progress` update arrives before the permission request, so `in_progress` alone is not treated as execution. `completed` (or tool output) is.

Some providers refuse a tool by their own rules without sending a permission request (Antigravity deny rules and hooks). A provider descriptor can recognize such refusals (`providerRejected`) from the provider's own failure message; any other failure without a request stays `tool.ambiguous_state`. A provider job can also report the tools that actually ran (`inspectState().executed`); each must match a call the host allowed.

| Event | Meaning | Effect |
|---|---|---|
| `tool.unauthorized_execution` | A tool completed after its request was rejected | Turn cancelled, result discarded |
| `tool.missing_enforcement` | A tool completed without any permission request | Turn cancelled, result discarded |
| `tool.ambiguous_state` | A tool started without a request and never finished, or a rejected call never reached a terminal state | Result discarded |
| `tool.unexpected` | A tool name the provider adapter does not know | Result discarded when it ran |
| `workspace.unexpected_change` | Files changed in the working directory that no allowed request explains | Result discarded |
| `state.unexpected_change` | New saved permissions, automations or jobs in the private provider state, or changed mandatory configuration | Result discarded |

`NativeAgent` secured sessions check all six after every turn and throw `security_violation` with `err.security`. The message and the `turn.discarded` reason name the confirmed violation when there is one; `err.security.violations` and `warnings` always hold the full list. Skill porting maps that to `ISOLATION_BREACH` and stops the job.

`SecuredConnection` (long-lived interactive chat) checks the four `tool.*` events: it cancels the turn as soon as a tool completes without an allowed request, and reports the result of each turn in a `security.turn` session event. It does not snapshot the workspace or the provider state between turns; the host decides what to do with an untrusted turn.

Rejections use `reject_once`. If a request offers no `reject_once` option, the provider restriction rejects it by cancelling the turn; the library never falls back to `reject_always` or `allow_always`.

## Providers

| Provider | `skill-porting` / `restricted` | Notes |
|---|---|---|
| OpenCode | Verified for 2.5.1 | Reference adapter. Other versions fail verification until tested. |
| Antigravity CLI (`agy`) | Verified for 1.5.32, 1.6.0, 1.6.1 and 1.6.2 | Settings deny rules + `strict` prompts + tool hook. 1.5.24 and older ignored permission rules over ACP and are refused. |
| Codex ACP | Unavailable | No verified permission gate. Use `standard`. |
| Mock ACP | Test double | Generic mapping, always verifies. For tests and examples only. |
| Custom providers | Unavailable unless they supply a `security` descriptor | See `ProviderSecurity` in `src/index.d.ts`. |

## Provider sign-in

Sign-in is separate from execution security. Signing in never changes a provider's security dimension, never
grants a tool permission and never selects a profile.

- Hidden processes only: absolute executables, no shell, `windowsHide: true`, stdin closed, timeouts, owned
  process trees. Unknown CLI questions stop the flow (`unexpected_prompt`); Core never answers menus.
- Sign-in URLs are validated against per-provider host allowlists before the host may open them; device codes
  and URLs are transient and never persisted by Core.
- Passwords, OTP, MFA, refresh tokens, cookies and provider databases are never read, requested or copied.
- Global logout and account switching require explicit confirmation (`confirmation_required`).
- Secured OpenCode jobs stay anonymous: OpenCode stores credentials and session history in one database, and
  a secured job must not inherit history or saved approvals, so the sign-in is not shared with it.

See [AUTHENTICATION.md](AUTHENTICATION.md#security-rules).

## What the library does not protect against

- A provider that executes a tool without asking and leaves no trace the monitor can see.
- Network access by the provider process itself (model traffic, telemetry). There is no network isolation; `skill-porting` only guarantees that no **tool** runs.
- Changes outside the working directory that happen between checks (the filesystem snapshot covers the working directory only and is point-in-time).
- Data the host chooses to put into prompts. Free models may retain prompts; do not send secrets, customer data or proprietary material to them.
- Concurrent processes racing path checks (paths are canonicalized at decision time).

## Reporting

See [SECURITY.md](../SECURITY.md).
