# Public API

## createAgent(options)

Main options: `appId`, `provider`, `workspace`, `runtimeDir`, `storage`, `credentials`, `permissionPolicy`, `mcpServers`, `providers`, `logger`, `settings`, `mockAgentPath`.

0.2.0: `profile` (`standard` by default, `restricted`, `skill-porting`), `permissions` (a `PermissionEngine` or its options), `jobsDir`, `appTools`.

0.3.0: `resumePolicy`, `sessionStore`, `personalSkills`, and per session `permissionMode` and `workspace` in the `standard` profile. See [DURABLE_SESSIONS.md](DURABLE_SESSIONS.md).

## Agent

- `listProviders()`
- `registerProvider(provider)`
- `createSession({ providerId, resumeSessionId, profile, workspace, background })`
- `listSavedSessions()`, `restoreSession(id)`, `forgetSession(id)`, `describePermissionModes(providerId)`, `describePersonalSkills(providerId)` (0.3.0)
- `describeSecurity({ providerId, profile })`: security description without verification
- `verifySecurity({ providerId, profile, workspace })`: verification in a throwaway job; never throws
- `verifyIsolation({ providerId })`: compatibility wrapper for `verifySecurity({ profile: 'skill-porting' })`
- `shutdown()`

## Session

- `run({ prompt, onEvent, signal, model, timeoutMs })`; secured sessions return `security` (`trusted`, `calls`, `violations`, `filesystem`, `state`) or throw `security_violation`
- `cancel()`
- `resolvePermission(requestKey, allow)` (`standard` profile)
- `setPermissionMode(mode)`, `workspace`, `permissionMode`, `resume`, `providerSessionId` (0.3.0)
- `security`: machine-readable profile, provider version, enforcement, verification, `osIsolation: false`, capabilities, limitations
- `close()`

States: `created`, `initializing`, `ready`, `running`, `waiting_permission`, `completed`, `cancelled`, `failed`, `closed`.

Errors carry `error.kind`: `unsupported`, `unavailable`, `auth_required`, `not_installed`, `busy`, `timeout`, `cancelled`, `offline`, `policy_blocked`, `security_blocked`, `security_violation`, `invalid_config`.

## Security (0.2.0)

- `createPermissionEngine(options)`, `PermissionEngine`: see [PERMISSIONS.md](PERMISSIONS.md)
- `createMemoryRuleStore()`, `createJsonFileRuleStore(file)`
- `createSecuredConnection(options)`, `SecuredConnection`: long-lived secured connection for applications
- `opencodeProviderSecurity({ resolveBinary, sourceEnv })`
- `describeSecurityProfile()`, `PROFILES`, `OPERATIONS`, `ToolMonitor`
- `security` namespace: `normalizeRequest`, `canonicalizePath`, `isInside`, `matchSensitive`, `SECURITY_EVENT_TYPES`, `redactText`, snapshots

Low-level exports remain for consumers that need ACP directly: `AcpConnection`, `AcpProxyConnection`, `buildBuiltinProviders`.

## Provider authentication (0.2.0)

- `createProviderAuth(options)`, `ProviderAuthManager`: detection, four-dimension health, GUI sign-in, logout scopes, models, quota. See [AUTHENTICATION.md](AUTHENTICATION.md).
- Agent methods: `detectProvider`, `getProviderVersion`, `getProviderHealth`, `getProviderStates`, `getAuthMethods`, `getAuthStatus`, `refreshAuthStatus`, `beginLogin`, `cancelLogin`, `logout`, `listModels`, `getUsageStatus`, `getCompatibilityMatrix`; `auth` events on the agent.
- `buildBuiltinAuthAdapters()`, `mockAuthAdapter()`, `validateAuthUrl()`, `redactAuthText()`
- Constants: `INSTALLATION`, `AUTHENTICATION`, `AVAILABILITY`, `SECURITY`, `AUTH_EVENTS`, `SUPPORT`, `AUTH_SCOPE`, `LOGOUT_SCOPE`
- `createProviderPreferences(store)`, `resolveProviderPreference({ request, preferences, states })`

## Errors, structured output, compatibility (0.2.0)

- `ERROR_CODES`, `NativeAgentError` (`code`, `kind`, `retryable`, `action`, `details`, `toJSON()`), `errorInfo(err)`
- `parseStructuredOutput(text, { schema })`, `validateSchema(value, schema)`
- `CONTRACT_VERSION`, `compatibility` (`snapshotPublicApi`, `compareSnapshots`, `LEGACY_DEEP_PATHS`). See [COMPATIBILITY.md](COMPATIBILITY.md).

## createSkillManager(options) — 0.2.0

Options: `appId`, `namespace`, `storage` (`get`/`put`/`delete`/`list`), `capabilities` (descriptors or a registry), `agent` (from `createAgent()` or a mock agent), `agentOptions`, `hostGuidance`, `policy` (`allowedPermissions`, `allowMutating`), `fetchImpl`, `auth` (header adapter), `limits`, `maxAttempts`, `sourceBudget`, `tokenizer`, `now`. The SkillManager is an `EventEmitter`.

- Import: `importGithub()`, `importLocal()`, `discover()`, `getCatalog()`
- Porting: `port()`, `resumePort()`, `cancel()`, `getJob()`, `getPreview()`, `rejectPreview()`
- Versions: `activate()`, `deactivate()`, `rollback()`, `list()`, `get()`, `history()`, `getReport()`
- Updates: `checkUpdates()`, `prepareUpdate()`, `customize()`, `getCustomizations()`
- Use: `bindWorkflow()`, `getWorkflow()`, `buildContext()`

Other exports: `createCapabilityRegistry`, `createInMemorySkillStore`, `createFileSystemSkillStore`, `createMockPortingAgent`, `SkillError`, and the `skills` namespace (validator, parser, schema constants). Skill errors carry a stable `error.code` (see `skills.SKILL_ERROR_CODES`) and `error.kind`.
