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
