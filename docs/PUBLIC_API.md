# Public API

## createAgent(options)

Options chính: `appId`, `provider`, `workspace`, `runtimeDir`, `storage`, `credentials`, `permissionPolicy`, `mcpServers`, `providers`, `logger`, `settings`, `mockAgentPath`.

## Agent

- `listProviders()`
- `registerProvider(provider)`
- `createSession({ providerId, resumeSessionId })`
- `shutdown()`

## Session

- `run({ prompt, onEvent, signal, model, timeoutMs })`
- `cancel()`
- `resolvePermission(requestKey, allow)`
- `close()`

State: `created`, `initializing`, `ready`, `running`, `waiting_permission`, `completed`, `cancelled`, `failed`, `closed`.

Lỗi có `error.kind`: `unsupported`, `unavailable`, `auth_required`, `not_installed`, `busy`, `timeout`, `cancelled`, `offline`, `policy_blocked`, `security_blocked`.

Export cấp thấp vẫn có cho consumer cần ACP trực tiếp: `AcpConnection`, `AcpProxyConnection`, `buildBuiltinProviders`.

## createSkillManager(options) — 0.2.0

Options: `appId`, `namespace`, `storage` (`get`/`put`/`delete`/`list`), `capabilities` (mảng descriptor hoặc registry), `agent` (từ `createAgent()` hoặc mock agent), `agentOptions`, `hostGuidance`, `policy` (`allowedPermissions`, `allowMutating`), `fetchImpl`, `auth` (adapter header), `limits`, `maxAttempts`, `sourceBudget`, `tokenizer`, `now`. SkillManager là `EventEmitter`.

SkillManager:

- Import: `importGithub()`, `importLocal()`, `discover()`, `getCatalog()`
- Porting: `port()`, `resumePort()`, `cancel()`, `getJob()`, `getPreview()`, `rejectPreview()`
- Version: `activate()`, `deactivate()`, `rollback()`, `list()`, `get()`, `history()`, `getReport()`
- Cập nhật: `checkUpdates()`, `prepareUpdate()`, `customize()`, `getCustomizations()`
- Sử dụng: `bindWorkflow()`, `getWorkflow()`, `buildContext()`

Export khác: `createCapabilityRegistry`, `createInMemorySkillStore`, `createFileSystemSkillStore`, `createMockPortingAgent`, `SkillError`, và namespace `skills` (validator, parser, hằng số schema). Lỗi Skill có `error.code` ổn định (xem `skills.SKILL_ERROR_CODES`) và `error.kind`.
