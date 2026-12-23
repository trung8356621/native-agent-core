# Native Agent Core

[Tiếng Việt](README.vi.md)

**A reusable Node.js runtime for native AI agents.** Connect provider CLIs, run sessions, register MCP tools, decide every tool request with a permission engine, and now:

> **Import community AI skills, adapt them to your application's capabilities, and manage versions without coupling your application to one provider.**

[![CI](https://github.com/trung8356621/native-agent-core/actions/workflows/ci.yml/badge.svg)](https://github.com/trung8356621/native-agent-core/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Package](https://img.shields.io/badge/package-0.2.0-informational)](package.json)
[![npm publish](https://img.shields.io/badge/npm-not%20published-lightgrey)](package.json)

## Scope

Native Agent Core focuses on integrating native AI agent runtimes into applications, including session orchestration, MCP, permission management and portable AI skills. Direct LLM API integrations belong to the host application's provider infrastructure.

## What problem does it solve?

**Agent runtime.** Native agent CLIs each bring their own process model, login flow, session protocol and tool prompts. Apps that embed them copy the same glue: start the provider, stream events, cancel a turn, register MCP servers, deny unsafe tools. Native Agent Core keeps that runtime in one library.

**Skills.** Communities publish AI skills as folders of Markdown (`SKILL.md`, references, agent definitions) written for one specific agent runtime: they call its tools, run its scripts and assume its permissions. Pasting them into a prompt either breaks (the tools do not exist in your app) or is unsafe (the text asks for a shell). The Skill Engine reads a skill as untrusted data, maps what it needs to what your app really provides, has your own agent rewrite it into a versioned Native Skill, validates the result, and lets the user activate, update or roll it back. Your app keeps working offline with the activated version and is not tied to the upstream repository or to one AI provider.

## Key features

Runtime (0.1.x):

- `createAgent()` for Node.js and Electron hosts; ACP sessions: create, stream, cancel, resume, close
- ACP adapters for OpenCode, Codex and Antigravity
- Consumer-supplied MCP servers, default-deny permission policy, isolation per `appId`
- Mock ACP provider for demos and tests, no API key

Security (0.2.0):

- Execution profiles: `skill-porting` (no tools at all), `restricted` (host decides every tool request), `standard` (0.1.x behavior)
- Secured sessions run the provider in a private, verified job (OpenCode 2.5.1: mandatory ask gate; Antigravity CLI 1.5.32, 1.6.0, 1.6.1 and 1.6.2: strict prompts, deny rules, tool hook and execution witness; both with private HOME and state, version pin, cleanup)
- Permission engine on operations and resources: provider restriction → profile → mandatory exclusions → allow rules → host callback; once/session/persistent decisions owned by the application
- Windows-aware path canonicalization (traversal, symlinks, junctions, UNC, device paths, ADS) and sensitive-file exclusions that allowlists cannot override
- Tool-call monitoring by call id, workspace and provider-state checks, structured security events with secret redaction
- `SecuredConnection` for long-lived application chats; machine-readable security descriptions (`osIsolation: false`)

Provider authentication and consumer SDK (0.2.0):

- Sign in to Antigravity, OpenCode and Codex from your own GUI: hidden CLI processes, no terminal, no numbered menus; the provider's website keeps passwords, consent and MFA
- Four independent state dimensions per provider (installation, authentication, availability, security) and structured `auth.*` events
- Validated sign-in URLs, transient device codes, masked accounts, explicit confirmation for global logout
- Provider and model preferences with explicit, reported fallback only
- Machine-readable errors (`ERROR_CODES`, `NativeAgentError`), schema-checked structured output, and a versioned compatibility contract checked in CI

Skill Engine (0.2.0, optional):

- Import from public GitHub repositories (pinned to a commit) or local folders, with hashes, license detection and strict limits
- Discovery of skills, sub-skills, agent definitions, references and runtime requirements, without AI
- Host capability registry; every agent-proposed mapping is verified, invented tools and privilege escalation are rejected
- AI porting through your existing `createAgent()` runtime, with retry, checkpoint, resume and cancellation
- Versioned Native Skill schema, validator, preview with coverage and changes, explicit activation
- Update checks without AI calls, update porting into candidates, customizations that survive updates, rollback
- Budgeted context builder that never cuts mandatory rules
- In-memory and atomic filesystem stores, or your own adapter; TypeScript declarations; stable error codes

Skill ecosystem (0.2.0, optional):

- Every ported skill has three layers: **knowledge** (principles, methods, thresholds, diagnostics — kept even when no tool exists), **requirements** (functional capability tags, levels, `anyOf`/`allOf`, original tool names) and **execution** (steps that could run once tools exist)
- Host-defined capability taxonomy with versioned contracts, aliases, data modes, deprecation and unverified proposals; Core ships no domain vocabulary
- Tool registry with implemented, planned and suggested tools, costs, and connection state scoped per user and site
- Deterministic matcher (no AI): selected tool, alternatives, remediation; free or included tools before paid ones; matching never executes anything
- Readiness in independent dimensions (knowledge, capabilities, analysis, write, security, data) with explicit counts instead of percentages
- Event-driven rematching: connect a tool and installed skills improve without porting again
- Tool demand across installed skills, budgeted knowledge context with deduplication, layer-by-layer version diffs

## Architecture

```mermaid
flowchart LR
  subgraph Host["Host application"]
    UI[UI and workflows]
    Caps[Capability declarations]
    Store[(Skill storage)]
  end
  subgraph Core["Native Agent Core"]
    API[createAgent] --> Session[Sessions and events]
    API --> MCP[MCP registry]
    API --> Policy[Permission engine and profiles]
    API --> Jobs[Private provider jobs]
    API --> Providers[Provider adapters]
    SM[createSkillManager] --> Import[Importer]
    SM --> Discover[Discovery]
    SM --> Port[Porting engine]
    SM --> Validate[Validator]
    SM --> Versions[Versions and updates]
    SM --> Context[Context builder]
    Port -->|skill-porting profile| API
  end
  GH[GitHub or local skill folder] --> Import
  Caps --> SM
  Store <--> SM
  UI --> SM
  UI --> API
  Context -->|skill context| Session
  Providers --> CLI[Provider CLI or API]
```

The library does not import Electron, product prompts, consumer MCP tools or business capabilities. See [docs/skill-engine.md](docs/skill-engine.md) for the full pipeline.

## Installation

Requires Node.js 20 or newer. The package is distributed from this public GitHub repository and is not published to the npm registry (`private: true`). Pin a tag or commit:

```bash
npm install github:trung8356621/native-agent-core#v0.1.1
```

`v0.2.0` will be tagged after release review. Until then, pin a commit of the `feature/skill-porting-engine` branch to try the Skill Engine.

## Quick start (under 5 minutes, no API key)

```bash
git clone https://github.com/trung8356621/native-agent-core.git
cd native-agent-core
npm install
npm test
node examples/node-basic/index.js        # agent runtime with the mock provider
node examples/skill-porting/index.js     # import → port → preview → activate → context
```

The mock provider does not call a model. The mock "port" is a deterministic restructuring used to exercise the pipeline, not an AI result.

## Agent runtime in 20 lines

```js
const path = require('node:path');
const { createAgent } = require('@trung8356621/native-agent-core');

const agent = createAgent({
  appId: 'example-node',
  provider: 'mock-acp',
  workspace: path.join(__dirname, '.workspace'),
  mockAgentPath: require.resolve('@trung8356621/native-agent-core/examples/shared/fake-acp-agent.js'),
  permissionPolicy: { allowedTools: [], autoAllowTools: false },
});

const session = await agent.createSession();
const result = await session.run({
  prompt: 'hello',
  onEvent: (e) => { if (e.type === 'message.delta') process.stdout.write(e.event.text || ''); },
});
await session.close();
await agent.shutdown();
```

## Execution profiles and permissions

```js
const { createAgent, createPermissionEngine } = require('@trung8356621/native-agent-core');

const engine = createPermissionEngine({
  appId: 'my-app',
  profile: 'restricted',
  rules: [{ effect: 'allow', operations: ['file.read', 'directory.list', 'search'], resources: ['/home/me/project/**'] }],
  onRequest: async (request) => askTheUser(request), // → { decision: 'allow' | 'deny', scope: 'once' | 'session' | 'persistent' }
});

const agent = createAgent({ appId: 'my-app', provider: 'opencode', workspace: '/home/me/project', permissions: engine });
const session = await agent.createSession({ profile: 'restricted' }); // private, verified OpenCode job
console.log(session.security); // { profile, providerVersion, enforcement, verification, osIsolation: false, limitations, ... }
const result = await session.run({ prompt: 'Summarize notes.md' }); // result.security.trusted
```

| | `skill-porting` | `restricted` | `standard` |
|---|---|---|---|
| Tools | none | per request, engine + host | provider rules + legacy policy |
| Shell | rejected | rejected | provider decides |
| `.env`, keys, credential stores | rejected | rejected | provider decides |
| Provider | private verified job | private verified job | shared runtime, user's setup |
| Verified providers | OpenCode 2.5.1, Antigravity CLI 1.5.32, 1.6.0, 1.6.1 and 1.6.2 | OpenCode 2.5.1, Antigravity CLI 1.5.32, 1.6.0, 1.6.1 and 1.6.2 | all |

Enforcement is **cooperative**: the provider is configured so it must ask before every tool, the library answers each request and checks afterwards that nothing ran without permission. It is not an OS sandbox. Secured OpenCode jobs do not use your OpenCode login, so only the free models OpenCode offers without login are available. Secured Antigravity jobs use the existing agy sign-in (found by agy in the operating system credential store) and consume that account's subscription quota. Read [docs/SECURITY_MODEL.md](docs/SECURITY_MODEL.md) and [docs/PERMISSIONS.md](docs/PERMISSIONS.md). Run `node examples/restricted-session/index.js` for a mock walkthrough.

## Skills

### Import a GitHub skill

```js
const { createAgent, createSkillManager, createFileSystemSkillStore } = require('@trung8356621/native-agent-core');

const skills = createSkillManager({
  appId: 'my-app',
  storage: createFileSystemSkillStore({ root: '/path/to/app-data/skills' }),
  capabilities: [
    { id: 'article.read', description: 'Read an article draft', permissions: ['read'] },
    { id: 'browser.read', description: 'Fetch and render a public page', permissions: ['read'], satisfies: ['network:network.fetch'] },
  ],
});

const source = await skills.importGithub({ repository: 'owner/repo', ref: 'main', path: 'skills' });
// { id, repository, commitSha, license: { spdx: 'MIT', … }, fileCount, … }

const catalog = await skills.discover(source);
for (const s of catalog.skills) console.log(s.id, s.portability, s.requirements.filter((r) => r.required).map((r) => r.id));
```

Nothing is cloned or executed. Scripts are listed but not downloaded. See `examples/skill-import`.

### Port a skill

```js
const agent = createAgent({ appId: 'my-app', provider: 'opencode' }); // porting opens skill-porting sessions
const skills = createSkillManager({ appId: 'my-app', agent, capabilities, storage, hostGuidance: 'Steps must work in a desktop assistant.' });

const preview = await skills.port({ source, skillIds: ['selected-skill'] });
for (const item of preview.items) {
  console.log(item.skill_id, item.status, item.compatibility?.status, item.missing_capabilities, item.changes);
}
```

Each attempt runs in a `skill-porting` session: a private, verified provider job in which every tool request is rejected. The porting agent gets library rules, your guidance, capability descriptors and fenced upstream text, and must answer with JSON. The library verifies mappings against your registry, validates the result and stores a candidate. Without an agent, items come back as `provider_required`; nothing is faked. See `examples/skill-porting`.

### Activate and use it

```js
await skills.activate(preview.id);   // only after the user confirms

await skills.bindWorkflow('example-workflow', { skills: ['selected-skill'], budget: 4000 });
const ctx = await skills.buildContext({ workflow: 'example-workflow', task: 'review this draft' });

const session = await agent.createSession();
await session.run({ prompt: `${ctx.context}\n\n${userRequest}` });
// ctx.skills → [{ id, version, content_hash, source_commit }] for audit
```

Activated skills work offline: `buildContext()` reads storage only.

### Handle upstream updates

```js
const updates = await skills.checkUpdates();                // no AI call, no file downloads
const next = await skills.prepareUpdate('selected-skill');  // new candidate; active version unchanged
await skills.activate(next.id);
await skills.rollback('selected-skill');                    // back to the previous version
```

User customizations (`skills.customize()`) are stored separately and survive updates; conflicts are listed in the preview. See `examples/skill-updates` and [docs/skill-versioning.md](docs/skill-versioning.md).

### Custom storage

```js
const store = {
  async get(key) { /* return the JSON value or null */ },
  async put(key, value, { ifAbsent } = {}) { /* write; with ifAbsent, throw if a different value exists */ },
  async delete(key) { /* return a boolean */ },
  async list(prefix) { /* return sorted keys under prefix */ },
};
createSkillManager({ appId: 'my-app', namespace: 'tenant-42', storage: store });
```

Keys are scoped by `appId` and `namespace`. The built-in filesystem store writes through a temp file, fsync and rename. See `examples/custom-capabilities`.

### Capability mapping

| Situation | Result |
|---|---|
| Host declared `satisfies` for the requirement | `compatible` |
| Agent proposed a registered, read-only capability | `partial` (substitution) |
| Agent proposed a capability the host did not register | rejected → `unsupported` |
| Capability is `unavailable` | `unsupported` |
| Capability needs permissions outside the policy (default: read only) | `requires_review`, not added to the skill |
| Nothing covers a required need | `unsupported`, listed in `missing_capabilities` |

A skill is fully compatible only when every required need is `compatible`.

### Knowledge, capabilities and readiness

```js
const { createCapabilityTaxonomy, createToolRegistry, createSkillEcosystem } = require('@trung8356621/native-agent-core');

const taxonomy = createCapabilityTaxonomy([{ id: 'page.fetch', display_name: 'Fetch a public page', data: { mode: 'live' } }]);
const tools = createToolRegistry([{ id: 'app.fetcher', implementation: 'implemented', cost: 'included', requires_auth: true, provides: [{ capability: 'page.fetch' }] }]);
const eco = createSkillEcosystem({ taxonomy, tools, manager: skills });   // manager from createSkillManager({ taxonomy, ... })

tools.setState('app.fetcher', { connection: 'connected', authorized: true }, { userId: 'u1', siteId: 's1' });
const [readiness] = await eco.readinessAll({ userId: 'u1', siteId: 's1' });
readiness.dimensions.execution.analysis;       // 'ready' | 'limited' | 'advisory_only' | 'blocked'
readiness.dimensions.capabilities.coverage;    // { satisfied: 1, total: 1, basis: '…' }
const ctx = await eco.knowledgeContext({ task: 'summarize a page', budget: 1200 }, { userId: 'u1', siteId: 's1' });
```

A skill keeps its knowledge when tools are missing; the agent can explain which evidence is needed but never claims a measurement. Details: [docs/skill-ecosystem.md](docs/skill-ecosystem.md).

### Security model

- Upstream content is data. It is never executed, and it cannot register MCP servers, grant tools or change the host policy.
- Paths are normalized; traversal, symlinks and submodules are skipped; redirects stay on GitHub hosts; size, count and time limits apply.
- Auth headers come from a host adapter and are never stored; secrets are redacted from prompts, errors and context.
- The porting prompt contains no host data, only capability descriptors.
- Porting runs in the `skill-porting` profile: no tool can run; a tool that runs anyway, an unexpected file change or a provider state change discards the turn (`ISOLATION_BREACH`).
- Agent output is validated: unknown capabilities, privilege escalation, scope fields, injected directives and secrets are rejected.
- Activation is explicit and re-validated; unknown licenses need acknowledgement.

Details: [docs/skill-security.md](docs/skill-security.md).

### Supported formats

| Format | Support |
|---|---|
| Folder with `SKILL.md` and YAML frontmatter (`name`, `description`, `metadata`, `allowed-tools`, `argument-hint`, `license`) | Yes |
| Repositories with many skills, nested skills, duplicate names | Yes (duplicates renamed and reported) |
| `references/`, `templates/`, `assets/`, `examples/` Markdown | Yes, as references (verbatim, on demand) |
| Agent definitions in `agents/*.md` with frontmatter | Discovered and linked; tool lists become optional requirements |
| Plugin manifests, hooks, installers, Python/Shell/JS scripts | Listed only; never executed |
| Private GitHub repositories | With a host auth adapter |
| GitLab, Bitbucket, archives, npm packages | Not yet |

### Compatibility matrix

| Area | Status |
|---|---|
| Node.js 20 and 22 (CommonJS) | CI on 20, local runs on 22 |
| Electron main process | Supported, no Electron import |
| Consumers that do not use skills | Unchanged behavior (0.1.1 API kept) |
| Porting with the mock provider | Tested |
| Porting with real providers | OpenCode 2.5.1 (free models) and Antigravity CLI 1.5.32, 1.6.0, 1.6.1 and 1.6.2 (subscription quota), both in the `skill-porting` profile; Codex is refused (no verified permission gate) |
| Real-world discovery of `AgriciDaniel/claude-seo` | Tested read-only (38 skills, 24 agent definitions, MIT) |
| Browsers, Deno, Bun | Not supported |

## Provider capability matrix

| Provider | Status | Runtime | MCP | Secured profiles | Notes |
|---|---|---|---|---|---|
| `opencode` | Implemented, security opt-in | ACP | HTTP when the runtime advertises it | Verified (2.5.1) | Free models by default. No paid fallback |
| `openai-codex` | Implemented, security opt-in | ACP | HTTP when the runtime advertises it | Unavailable | ChatGPT login only. API keys are not used |
| `google-antigravity` | Implemented, security opt-in | ACP | HTTP when the runtime advertises it | Verified (agy 1.5.32, 1.6.0, 1.6.1, 1.6.2) | `standard` stays gated on Windows 10; agy 1.5.24 and older are refused |
| `anthropic-claude-code` | Policy blocked | Not started | No | Unavailable | Discovery only |
| `mock-acp` | Test and demo | Fake ACP | HTTP | Test double | Not a real model |

Sign-in support per provider (browser, device code, logout scope, quota, model listing) is in the [authentication matrix](docs/PROVIDERS.md#authentication-matrix).

Unknown capabilities stay `unknown`. This project is not affiliated with, endorsed by, or an official partner of OpenAI, Google, Anthropic, OpenCode or other vendors, nor of the authors of skills you import.

## Node.js, Electron, MCP and permissions

`createAgent()` runs in plain Node.js. The host can pass `safeStorage` from the Electron main process through `createSafeStorageCredentialStore`. MCP transport is HTTP by default; stdio stays off unless the host enables it. In the `standard` profile, tools outside the allowlist, shell, write, delete, move and fetch are denied when the provider asks. For a desktop chat that stays open, `createSecuredConnection()` replaces an `AcpProxyConnection` and turns unknown requests into `approval.required` events with the operation, resources and the scopes the user may choose. See [Electron integration](docs/ELECTRON_INTEGRATION.md), [MCP](docs/MCP_INTEGRATION.md), [Permissions](docs/PERMISSIONS.md) and [Security model](docs/SECURITY_MODEL.md).

## Examples

| Example | Shows |
|---|---|
| `examples/node-basic`, `streaming`, `cancel` | Agent runtime with the mock provider |
| `examples/custom-mcp`, `permission`, `custom-provider`, `electron-host` | MCP, legacy policy and permission engine, providers, Electron credentials |
| `examples/restricted-session` | Restricted profile, allow rules, mandatory exclusions, custom host callback |
| `examples/secured-connection` | Long-lived secured connection with an approval dialog and session-scoped grants |
| `examples/skill-import` | Import (bundled samples, or `owner/repo` from GitHub) and discovery |
| `examples/skill-porting` | Port with `createAgent()`, preview, activate, context |
| `examples/skill-updates` | Update detection, update port, customizations, rollback |
| `examples/custom-capabilities` | Capability registry, mapping verification, custom storage |
| `examples/provider-auth` | GUI-style sign-in with a simulated CLI: methods, device code, masked account, logout scopes |
| `examples/skill-ecosystem` | Taxonomy, tools, readiness per user and site, rematching without re-porting, demand, knowledge context |

## Current limitations

- Early `0.x` library. The Skill Engine API may still change before 1.0.
- Real AI ports have been exercised on five community skills with Antigravity CLI; quality varies by model. Review ports before activating them.
- Capability matching is only as good as the host's taxonomy and tool declarations. Core does not verify that a declared tool really provides a capability.
- Requirement detection and injection detection are heuristics; the structural guarantees come from the capability registry and the permission policy.
- GitHub is the only remote source; trees larger than one GitHub listing need a narrower path.
- One process per store: the filesystem store is atomic per record but has no cross-process lock.
- Claude Code remains policy-blocked; stdio MCP is off by default.
- Sign-in completion with a real account has not been exercised for any provider in automated tests (they use a simulated CLI). Antigravity, OpenCode and Codex flows were verified up to the provider's sign-in page or device code; existing sign-ins, model listing and quota were verified against real CLIs.
- Some human-readable messages from the provider layer are in Vietnamese; handle errors by `code`, not by message text.
- Secured profiles are cooperative enforcement, not an OS sandbox, and there is no network isolation. A provider that runs a tool without asking is detected after the fact where possible, not prevented.
- Only OpenCode 2.5.1 and Antigravity CLI 1.5.32, 1.6.0, 1.6.1 and 1.6.2 are verified for `skill-porting` and `restricted`. Other versions fail verification until tested; other providers are unavailable in secured profiles.
- Secured OpenCode jobs run without the user's OpenCode login: only free models that need no login. Free models may retain prompts; do not send confidential data.
- Security testing so far is on Windows 10 with Node.js 22.

## Documentation

- [Consumer SDK guide](docs/CONSUMER_INTEGRATION.md) · [Authentication](docs/AUTHENTICATION.md) · [Compatibility policy](docs/COMPATIBILITY.md) · [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Security model](docs/SECURITY_MODEL.md) · [Permissions](docs/PERMISSIONS.md) · [Migrating to 0.2.0](docs/MIGRATION_0.2.md) · [Electron integration](docs/ELECTRON_INTEGRATION.md)
- [Skill Engine](docs/skill-engine.md) · [Skill ecosystem: knowledge, capabilities, readiness](docs/skill-ecosystem.md) · [Native Skill schema](docs/skill-schema.md) · [Skill security](docs/skill-security.md) · [Versioning and updates](docs/skill-versioning.md) · [Adopting 0.2.0](docs/skill-migration.md) · [Migrating from the removed Responses API provider](docs/MIGRATION_RESPONSES_PROVIDER.md)
- [Architecture](docs/ARCHITECTURE.md) · [Public API](docs/PUBLIC_API.md) · [Providers](docs/PROVIDERS.md) · [Session lifecycle](docs/SESSION_LIFECYCLE.md)
- [MCP](docs/MCP_INTEGRATION.md) · [Legacy permission policy](docs/PERMISSION_POLICY.md) · [Storage and credentials](docs/STORAGE_AND_CREDENTIALS.md)
- [Mock terminal demo](docs/DEMO.md) · [Testing](docs/TESTING.md) · [Vietnamese README](README.vi.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Keep the CommonJS API, add mock tests, never call real providers in tests, and never execute imported content.

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Skills you import keep their own licenses.
