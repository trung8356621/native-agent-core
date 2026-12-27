# Changelog

## 0.3.0 — Unreleased

Durable sessions for hosts that keep native agent sessions open, see [docs/DURABLE_SESSIONS.md](docs/DURABLE_SESSIONS.md). Additive; defaults are those of 0.2.0 except where noted:

- `resumePolicy: 'strict' | 'fallback'` on `createAgent` and `createSession`. `strict` rejects with `resume_failed` instead of opening a new session. The default still opens one, and now reports it (`session.resume`, `session.resume_failed`).
- `sessionStore`, `createJsonFileSessionStore()`, `createMemorySessionStore()`, `listSavedSessions()`, `restoreSession()`, `forgetSession()`.
- `permissionMode` (`read-only`, `workspace-write`), `session.setPermissionMode()`, `describePermissionModes()`. Set and confirmed before every turn.
- `approval` on permission requests: command, folder, paths, diffs and what is missing.
- `tool.completed` carries `changes` (same shape as `approval.changes`) and `changesTruncated` when the runtime reports the diff, also for edits made without asking.
- `finalText`, `finalSource`, `finalComplete` and `messages` on run results. `text` is unchanged. `message.delta` carries `messageId` when the runtime sends one.
- `personalSkills: 'disabled'` and `describePersonalSkills()` (Codex; also turns off account plugins).
- Behavior change: `createSession({ workspace })` is honored in the `standard` profile and must be an existing absolute folder. It was ignored before.
- Behavior change: a Codex session resumed without `permissionMode` is set to `read-only`, so permissions restored by the runtime are not taken over.
- Fixed: sessions opened at the same time could start two runtime processes for one provider; a session that failed to open stayed registered; the late exit of a replaced runtime unregistered its successor.

## 0.2.0 — Unreleased (release review pending)

Provider authentication and consumer SDK, see [docs/AUTHENTICATION.md](docs/AUTHENTICATION.md):

- `createProviderAuth()` / `ProviderAuthManager` and the same methods on the agent: `detectProvider`, `getProviderVersion`, `getProviderHealth`, `getProviderStates`, `getAuthMethods`, `getAuthStatus`, `refreshAuthStatus`, `beginLogin`, `cancelLogin`, `logout`, `listModels`, `getUsageStatus`, `getCompatibilityMatrix`.
- Adapters for Google Antigravity (ACP `authenticate`, `oauth-personal`), OpenCode (device flow, explicit credential ids), Codex (application profile, browser and device flows) and Claude Code (detection only, policy-blocked). Simulated `mockAuthAdapter()` for tests.
- Hidden process runner: absolute executables, no shell, `windowsHide`, timeouts, cancellation, owned process trees, unknown-prompt guard (`unexpected_prompt`). No PTY dependency.
- Four-dimension provider state, `auth.*` events, URL allowlists (`validateAuthUrl`), redaction (`redactAuthText`), masked accounts, confirmation for global logout and account switch.
- `createProviderPreferences()` and `resolveProviderPreference()`: default provider and model, last successful provider, explicit fallback only.
- `ERROR_CODES`, `NativeAgentError`, `errorInfo()`: machine-readable errors; legacy `kind` values preserved.
- `parseStructuredOutput()`, `validateSchema()`.
- Compatibility contract 1 with baseline `compat/baselines/v0.2.0.json`, `npm run compat`, three synthetic consumer fixtures and a strict TypeScript consumer in CI. See [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).
- The package now ships `compat/`. The mock ACP agent accepts a scripted `MOCK_REPLY<<…>>MOCK_REPLY` block for deterministic structured-output tests.

Experimental DeepSeek Harness provider (additive):

- `deepseek-harness` over the official ACP server, listed only when the host passes `deepseekHarness.authorize` (its spending gate) and off until the user accepts the risk. A loopback gateway holds the API key, refuses every request that offers a tool, forwards listed fields only and reports real token usage. Tasks of one workspace can share a session (`reuseTurns`). No OS sandbox: personal development only.

Run correlation, budgets and outcomes (additive), see [docs/RUN_CONTROL.md](docs/RUN_CONTROL.md):

- `createSession({ externalRunId, budget })` and `run({ externalRunId })`. The id is copied onto event envelopes, security and permission-engine audit events, the host permission callback and outcomes; `sessionId`, `turnId` and `correlationId` are unchanged.
- Budgets per session: `maxTurns`, `maxToolCalls`, `maxDurationMs`, `maxConsecutiveErrors`, `maxTokens` (provider-reported usage). `session.budgetStatus()`, `budget.exceeded` event, `BUDGET_KEYS`, `BUDGET_LIMITATIONS`.
- `session.run()` results and errors carry `outcome` (`completed`, `cancelled`, `permission_denied`, `quota_exhausted`, `budget_exceeded`, `provider_disconnected`, `timeout`, `security_violation`, or `error` with the original code). `turn.outcome` event, `RUN_OUTCOMES`, `classifyOutcome()`. New error codes `budget_exceeded`, `provider_disconnected`; existing error kinds are unchanged.

Consumer readiness (P0 review):

- A permission engine of another `appId` is refused. Secured sessions are bound to the engine's user: after an account switch, runs and pending decisions are rejected; recreate the session.
- Cancellation before start, during inference and while a permission request is pending rejects the request and ends the turn. `close()` is idempotent and cancels the running turn. Secured sessions cannot be resolved through `session.resolvePermission()`.
- `appTools` match MCP tools that providers wrap (`call_mcp_tool`) or prefix (`server_tool`). With more than one MCP server only `server/tool` keys map to a capability; bare aliases stay MCP requests (fail closed).
- `session.run()` judges only the current turn's provider tool record, so follow-up turns are no longer discarded as `tool.unauthorized_execution`.
- Secured sessions recognize the host MCP tools declared for the session (`appTools` `server/tool`, server registered on that session) under the provider's spelling (`server_tool` on OpenCode 2.5.1). Before, every host MCP call on OpenCode ended the turn as `tool.unexpected` before its permission request. Recognition is not permission: the call still goes through the permission engine. Undeclared tools, tools of another session's server, spellings two declared tools share, spellings equal to a provider built-in (`ProviderSecurity.knownTools`, new, optional) and names the provider always denies (`ProviderSecurity.isDeniedTool`, new, optional) are not recognized; the last three are also refused by the permission mapping (fail closed). Verified with a real OpenCode 2.5.1 canary.
- A turn discarded for several violations is named after the confirmed one (error message and `turn.discarded` reason). Before, an unknown tool could be reported as `tool.ambiguous_state` instead of `tool.unexpected`, depending on event timing. The violation list and the decision to discard are unchanged.
- New example `examples/consumer-run`: host-owned MCP cancellation, `externalRunId`, budgets and outcomes.

Skill ecosystem (knowledge / requirements / execution), see [docs/skill-ecosystem.md](docs/skill-ecosystem.md):

- Native Skill schema 1.1 (porting template 1.2.0) adds optional `knowledge_base`, `requirements` and `execution` layers. Schema 1.0 documents stay valid and are migrated in memory; stored versions are never rewritten.
- Knowledge sections are typed, traceable to upstream paths, and marked by origin (`source`, `adaptation`, `host_interpretation`) and status (`preserved`, `adapted`, `unsupported_execution`, `missing_source`, `truncated`, `rejected`). Missing tools never remove knowledge.
- `createCapabilityTaxonomy()`: host-defined capability tags with versioned contracts, aliases (conflicts throw `CAPABILITY_CONFLICT`), data modes, granularity, maximum age, access, scope, related capabilities, deprecation and unverified proposals.
- `createToolRegistry()`: implemented / planned / suggested tools, costs, kinds, and connection, authorization, permission and data state scoped per user and site.
- `resolveSkillRequirements()`: deterministic matching with `available`, `partial`, `missing`, `disconnected`, `unauthorized`, `stale`, `incompatible`, `unsupported`, `requires_review`, `disabled`; selected tool, alternatives, remediation; free or included tools before paid ones; host preferences.
- `computeReadiness()`: independent knowledge, capability, analysis, write, security and data dimensions with explicit counts; no percentages.
- `createSkillEcosystem()`: event-driven rematching on tool, connection, permission, taxonomy and skill changes; `computeToolDemand()`; `resolveKnowledgeContext()` (local BM25-style retrieval, budget, deduplication, untrusted-reference header); `diffSkillLayers()`.
- Imported requirements cannot carry executable fields (adapter, command, endpoint, install, MCP server, script, credentials, permissions, …); they are dropped and reported as `requirement_field_dropped`. Runtime, shell, credential and unmapped script requirements are marked `mechanism` and are not counted as missing capabilities.
- `SkillManager.uninstall()` hides a skill without deleting versions; deactivated skills stay installed with lifecycle `inactive`; `list({ includeRemoved })`.
- New example `examples/skill-ecosystem`.

**Breaking changes** (see [docs/MIGRATION_0.2.md](docs/MIGRATION_0.2.md)):

- The experimental `fosta` provider and the `OpenAiResponsesConnection` Responses API adapter are removed. Native Agent Core focuses on native AI agent runtimes; direct LLM API integrations belong to the host application's provider infrastructure. See [docs/MIGRATION_RESPONSES_PROVIDER.md](docs/MIGRATION_RESPONSES_PROVIDER.md).
- The ACP client never selects `reject_always`. Rejections use `reject_once`; without it the request is answered as cancelled.
- `verifyIsolation()` now runs the `skill-porting` verification in a throwaway private job. `src/providers/opencode-isolation.js` and its workspace deny-file check are removed.
- Skill porting runs every attempt in a `skill-porting` session. Providers without verified security are refused (`PORTING_AGENT_NOT_ISOLATED`); the `allowToolAccess` porting option is removed; the porting template version is 1.1.0.

Security (Layer A and B):

- Add execution profiles `skill-porting`, `restricted` and `standard` (default), with machine-readable security descriptions (`describeSecurity()`, `verifySecurity()`, `session.security`) that report enforcement, verification, `osIsolation: false`, capabilities and limitations.
- Add private OpenCode jobs for secured profiles: mandatory ask-gate configuration (`"*": "ask"` with name-level denies for `execute`, `automation_*`, `opencode_*`, `classify`, `generate_*`), private HOME/APPDATA/XDG/TEMP, environment allowlist, version pin (2.5.1), verification of effective agent permissions and configuration sources, read-only inspection of the private state database, cleanup after success, failure, timeout and cancellation, stale-job sweep. The user's OpenCode configuration, database and login are not used or modified.
- Add the permission engine (`createPermissionEngine`): operations and resources instead of tool names; provider restriction → profile → mandatory exclusions → allow rules and saved decisions → host callback; once, session and persistent (application-owned) scopes; rejection when unattended, in the background, without a callback, or on callback failure or timeout.
- Add Windows-aware path canonicalization (no string-prefix checks): traversal, symlinks, junctions, case, UNC, device paths, alternate data streams, reserved names, trailing dots and spaces, 8.3 names, nonexistent targets, multi-file and mismatched requests.
- Add mandatory sensitive-file exclusions (environment files, SSH and cloud credentials, keys and certificates, browser and OS credential stores, AI tool state, sensitive system configuration) that allow rules cannot override; applications can add more.
- Add tool-call monitoring by call id (unauthorized execution, missing enforcement, ambiguous state, unexpected tools), workspace snapshots and provider-state checks; untrusted turns are discarded (`security_violation`).
- Add `createSecuredConnection()` for long-lived application chats under the `restricted` profile, `opencodeProviderSecurity()` for consumers with their own provider registry, JSON and in-memory permission rule stores, and structured security events with secret redaction.
- Add Antigravity CLI security for `skill-porting` and `restricted` (`antigravityProviderSecurity()`), verified on agy 1.5.32, 1.6.0, 1.6.1 and 1.6.2: private `--gemini-dir`, private HOME/APPDATA/TEMP, `toolPermission: "strict"`, deny rules per profile, built-in plugins off, empty MCP configuration, a `PreToolUse` hook that denies every tool the profile does not allow by name and a `PostToolUse` execution witness checked after each turn. agy 1.5.24 and older (which ignored permission rules over ACP) are refused. Job helpers shared with OpenCode moved to `src/providers/job-common.js`.
- Provider descriptors may recognize refusals made without a permission request (`providerRejected`), and jobs may report executed tools (`inspectState().executed`); executions without a host approval are `tool.unauthorized_execution`, in `NativeAgent` sessions and in `SecuredConnection`.
- Provider mappers may supply paths and MCP targets from provider-specific argument names.
- `createPermissionEngine({ userId })` accepts a function so saved and session decisions follow the signed-in user; with no user, saved decisions are neither used nor created.
- Lint guards: `src/security` must not import `child_process`, `vm`, `worker_threads` or Electron or use `eval`; no source file may select `allow_always` or `reject_always`.

Skill Engine (optional):

- Add `createSkillManager()` to import community skills from public GitHub repositories (pinned to a commit) or local folders, with file hashes, license and author detection, size/count/time limits, safe paths and no code execution.
- Add discovery of skills, nested skills, agent definitions, references, scripts and runtime requirements, with duplicate, circular and missing-reference diagnostics. No AI call.
- Add a host capability registry and resolver. Agent-proposed mappings are verified; unknown capabilities and permission escalation are rejected.
- Add AI porting through the `skill-porting` profile: fenced untrusted sources, source budget, JSON output contract, bounded retries with repair (including `PROVIDER_CANCELLED` when the provider ends a turn after a rejected tool request), `RATE_LIMITED` stops with a checkpoint, resume and cancellation, per-attempt log in previews.
- Add the versioned Native Skill schema (1.0), validator (secrets, injection, scope fields, unexecutable instructions), previews, explicit activation with license gate, rejection, deactivation and rollback.
- Add update checks without AI calls, update porting into candidates, content/runtime/license impact, diffs, and user customizations kept apart from upstream content.
- Add a budgeted context builder that never cuts mandatory rules, and workflow bindings.
- Add in-memory and atomic filesystem stores with `appId`/`namespace` isolation, plus a documented custom store contract.
- Add a deterministic mock porting agent for tests and examples. It is not an AI model.
- The injection detector no longer flags protective prohibitions ("never print credentials") while still flagging requests, including ones that hide behind a negation.
- Fix agent linking by bare name when a skill shares the name, and keep unavailable write capabilities as guidance instead of forcing invented capability ids.

Docs, examples and types:

- Add [SECURITY_MODEL.md](docs/SECURITY_MODEL.md), [PERMISSIONS.md](docs/PERMISSIONS.md), [MIGRATION_0.2.md](docs/MIGRATION_0.2.md); English rewrites of the architecture, providers, policy and public API pages.
- Add examples `restricted-session`, `secured-connection`, the permission engine in `permission`, and `skill-import`, `skill-porting`, `skill-updates`, `custom-capabilities`. The bundled fake ACP agent can script OpenCode-shaped tool calls.
- TypeScript declarations for profiles, the permission engine, rule stores, `SecuredConnection` and security descriptions.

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
