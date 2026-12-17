# Permissions

The permission engine decides every tool request of a secured session (`restricted` and `skill-porting` profiles). It works on **operations and resources**, not on tool names, so the same rules apply to any provider whose adapter maps its tools.

Read [SECURITY_MODEL.md](SECURITY_MODEL.md) first for what the engine can and cannot guarantee.

## Operations

| Operation | Resource type | Examples (OpenCode tools) |
|---|---|---|
| `file.read` | `path` | `read` |
| `file.write` | `path` | `write` |
| `file.edit` | `path` | `edit`, `multiedit`, `patch` |
| `file.delete` | `path` | |
| `directory.list` | `path` (the working directory when none is given) | `list`, `glob` |
| `search` | `path` | `grep` |
| `shell` | `command` | `shell`, `bash` |
| `network` | `url` | `webfetch`, `websearch`, `codesearch` |
| `subagent` | `subagent` | `task`, `subagent` |
| `mcp` | `mcp` (`server/tool`) | tools of MCP servers passed to the session |
| `app` | `capability` | tools listed in `appTools` |
| `unknown` | — | anything the adapter cannot map |

Each operation is decided on its own: allowing `file.read` does not allow `directory.list` or `search`.

## Order of evaluation

```mermaid
flowchart TD
  R[Request] --> N{Normalized?<br/>paths canonical, arguments match locations}
  N -- no --> X1[reject]
  N -- yes --> A{Provider restriction}
  A -- denied tool / no reject_once --> X2[reject, protected]
  A -- ok --> P{Profile forbids operation?}
  P -- yes --> X3[reject, protected]
  P -- no --> E{Mandatory or app exclusion?}
  E -- yes --> X4[reject, protected]
  E -- no --> L{Allow rule, session grant<br/>or stored decision?}
  L -- allow --> OK[allow]
  L -- exclude --> X5[reject]
  L -- none --> U{Interactive, foreground,<br/>callback registered?}
  U -- no --> X6[reject]
  U -- yes --> H[Host callback]
  H -- allow --> OK
  H -- deny / error / timeout --> X7[reject]
```

"Protected" rejections are never offered to the host: a dialog cannot authorize shell in `restricted`, a denied OpenCode tool, or a `.env` file.

## Creating an engine

```js
const { createAgent, createPermissionEngine, createJsonFileRuleStore } = require('@trung8356621/native-agent-core');

const engine = createPermissionEngine({
  appId: 'my-app',                 // required; rules are scoped by appId and userId
  userId: 'user-42',               // default 'default'; or () => currentUserId() (null = nobody signed in)
  profile: 'restricted',
  rules: [
    { effect: 'allow', operations: ['file.read', 'directory.list', 'search'], resources: ['/home/me/project/**'] },
    { effect: 'allow', operations: ['network'], resources: ['https://docs.example.com/*'] },
    { effect: 'allow', operations: ['mcp'], resources: ['my-server/read_*'] },
    { effect: 'exclude', operations: '*', resources: ['/home/me/project/private/**'] },
  ],
  exclusions: { names: ['customer-export.csv'], directories: ['exports'] }, // added to the mandatory list
  store: createJsonFileRuleStore('/home/me/.my-app/permission-rules.json'),
  onRequest: async (request, { sessionId, signal }) => askTheUser(request), // { decision, scope }
  timeoutMs: 120000,
});

const agent = createAgent({ appId: 'my-app', provider: 'opencode', workspace: '/home/me/project', permissions: engine });
const session = await agent.createSession({ profile: 'restricted' });
```

Rule resources:

- **Paths** (for path operations): an absolute path, or `dir/**` for everything below `dir`. Paths are canonicalized when the rule is created. An invalid path throws `PermissionConfigError`.
- **URLs**: an origin (`https://example.com`) or a prefix ending in `*`.
- **Identifiers** (MCP `server/tool`, capabilities, subagents, commands): an exact value or a prefix ending in `*`.
- `*` matches every resource of the listed operations.

`effect: 'deny'` is accepted as an alias of `exclude`.

## The host callback

`onRequest(request, ctx)` receives a frozen view:

```js
{
  toolCallId, toolName, title,
  operation: 'file.write',
  resources: [{ type: 'path', value: 'C:\\project\\draft.md' }],
  reason: null,
  sessionId: 's-1',
  scopes: ['once', 'session', 'persistent'], // what the profile lets the user choose
}
```

Return `{ decision: 'allow' | 'deny', scope: 'once' | 'session' | 'persistent' }` (or the strings `'allow'` / `'deny'`, meaning once). Anything else, an exception, or no answer within `timeoutMs` is a rejection. The callback is cancelled when the turn is cancelled.

Scopes:

| Scope | Stored where | Applies to |
|---|---|---|
| `once` | nowhere | this request |
| `session` | engine memory, keyed by session, operation and resource | later requests of the same session; cleared when the session closes |
| `persistent` | the application's rule store | later sessions of the same `appId` and `userId` |

When the signed-in user can change while the application runs, pass `userId` as a function. It is called on every decision: saved and session decisions follow the current user, and while it returns nothing, saved decisions are neither used nor created and `persistent` is not offered. A rule matches only its own application, user, operation and canonical resource.

Persistent decisions are application rules. The engine never answers a provider with `allow_always`, and it never relies on a provider's own "Always allow" store. A profile that does not allow persistent rules (`skill-porting`) downgrades `persistent` to `session`.

Engine events (`engine.on('event', ...)`): `permission.requested` before the callback, `permission.decided` for every decision with `layer` and `reason`.

## Paths

Path checks never use string prefixes. Before a decision the engine:

- rejects NUL bytes, device paths (`\\.\`, `\\?\GLOBALROOT`, `\??\`), UNC paths, alternate data streams (`file:stream`), reserved names (`CON`, `NUL`, `COM1`, … also with an extension), segments that end with a dot or a space, drive-relative paths (`C:file`) and 8.3 short names of paths that do not exist yet;
- resolves `..`, symlinks and junctions through the deepest existing ancestor (`realpath`), so a link inside the workspace that points outside it is judged by its target;
- compares case-insensitively on Windows;
- for multi-file requests, decides every path; one rejected path rejects the request;
- rejects requests whose tool arguments name a different path than the reported locations.

## Mandatory exclusions

These are rejected in every secured profile, even inside an allowlisted workspace:

- environment and credential files: `.env`, `.env.*`, `.netrc`, `.npmrc`, `.git-credentials`, `credentials`, `credentials.json`, `auth.json`, `oauth_creds.json`, `secrets.json`, `master.key`, service-account files;
- keys and certificates: `.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.ppk`, `.gpg`, `.asc`, `.kdbx`, `.ovpn`, `.p8`, `.der`, `.crt`, `.cer`, SSH keys (`id_rsa`, `id_ed25519`, …), Terraform state and variables;
- credential directories: `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `.config/gcloud`, `.config/gh`, AI tool state (`.config/opencode`, `.local/share/opencode`, `.codex`, `.claude`, `.gemini`);
- browser profiles and cookie/login stores, OS credential stores (`Microsoft/Credentials`, `Protect`, `Vault`, macOS keychains);
- sensitive system configuration (`/etc/shadow`, `/etc/sudoers`, `/etc/ssh`, `Windows/System32/config`, `ntds.dit`).

Applications can add names, prefixes, extensions, directories, exact paths or a `match(path)` function through `exclusions`. They cannot remove entries. Shell commands and URLs that mention a sensitive file are treated the same way.

## Interactive connections

For a chat that stays open across many turns, use `createSecuredConnection()`; it exposes the AcpProxyConnection surface and turns unknown requests into `approval.required` events with a `permission` field. If the engine has no `onRequest`, the connection's own bridge is used. See [examples/secured-connection](../examples/secured-connection/index.js).

## Legacy ACP policy

`permission.decidePermission()` and `createAgent({ permissionPolicy })` (allowlisted tool names, `autoAllowTools`) still drive the `standard` profile. They decide only what the provider chooses to ask. See [PERMISSION_POLICY.md](PERMISSION_POLICY.md).
