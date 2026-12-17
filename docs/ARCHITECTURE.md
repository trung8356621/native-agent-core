# Architecture

Native Agent Core is a CommonJS package.

- `src/core/agent.js`: the public runtime (`createAgent`), sessions, execution profiles, secured turns
- `src/security`: permission engine, operations, path canonicalization, sensitive-file exclusions, profiles, rule stores, tool monitor, filesystem snapshots, security events (no `child_process`, `vm` or `eval`; checked by lint)
- `src/providers`: provider registry, status, model config, quota; `opencode-security.js` (private OpenCode jobs and verification); `secured-connection.js` (long-lived secured connection for applications)
- `src/acp`: ACP client, proxy process, embedded inputs
- `src/mcp`: MCP registration
- `src/permission`: legacy default-deny ACP policy (`standard` profile) and the secured policy modes (`reject_all`, `delegate`)
- `src/storage`: in-memory stores
- `src/electron`: credential adapter (does not import Electron)
- `src/runtime`: executable discovery, environment filter, process helpers

The ACP proxy runs in a child process, so the SDK and the provider process do not share the host's lifecycle when the host is killed. The host sends a serialized policy and, in the `standard` profile, an absolute path to a permission plugin. In secured profiles the plugin is bypassed: the proxy either rejects every request (`reject_all`) or forwards every request to the parent (`delegate`), where the permission engine decides.

```mermaid
flowchart LR
  Host --> Agent[createAgent / SecuredConnection]
  Agent --> Engine[Permission engine]
  Agent --> Job[Private provider job]
  Agent --> Proxy[ACP proxy child]
  Proxy --> Provider[opencode acp]
  Provider -- request_permission --> Proxy
  Proxy -- approval.required --> Agent
  Agent --> Engine
  Engine -- allow / reject --> Proxy
```

Business policy stays in the consumer. See [SECURITY_MODEL.md](SECURITY_MODEL.md) and [PERMISSIONS.md](PERMISSIONS.md).

## Skill Engine (0.2.0)

`src/skills` is optional and runs only when the host calls `createSkillManager()`. It does not import Electron, `child_process`, `vm` or `worker_threads` (checked by lint).

- `sources.js`: GitHub import (API and raw, pinned commit, blob hash check) and local folders; limits; traversal and symlink protection
- `discovery.js`, `frontmatter.js`, `license.js`: skill catalog, references, agent definitions, runtime requirements, licenses
- `capabilities.js`: host capability registry and resolver
- `porter.js`, `mock-agent.js`, `schema.js`, `validator.js`: porting prompt, porting through `skill-porting` sessions, validation
- `manager.js`: jobs, previews, activation, versions, rollback, updates, customizations, workflows
- `updates.js`, `context.js`, `store.js`: diffs, budgeted context builder, in-memory and filesystem stores

Details: [skill-engine.md](skill-engine.md).
