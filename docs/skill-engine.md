# Skill Engine

The Skill Engine imports community AI skills, adapts them to the capabilities of your application, and manages versions. It is an optional module: `createAgent()` does not load it, and applications that do not call it behave exactly as in 0.1.x.

```js
const { createAgent, createSkillManager, createFileSystemSkillStore } = require('@trung8356621/native-agent-core');
```

## Pipeline

```mermaid
flowchart LR
  Src[GitHub repo or local folder] --> Imp[Source importer]
  Imp --> Snap[(Immutable snapshot)]
  Snap --> Disc[Discovery and parsing]
  Disc --> Cat[Catalog: skills, agents, references, requirements]
  Cat --> Port[Porting engine]
  Caps[Host capability registry] --> Port
  Agent[createAgent runtime] --> Port
  Port --> Val[Validator]
  Val --> Cand[(Candidate version)]
  Cand --> Prev[Preview: compatibility, coverage, changes]
  Prev -->|host confirms| Act[(Active version)]
  Act --> Ctx[Context builder]
  Ctx --> Turn[Agent turn in the host]
  Snap -.-> Upd[Update checker]
  Upd -->|relevant change| Port
```

| Stage | Module | AI call | Network |
|---|---|---|---|
| Import | `sources.js` | No | GitHub API and raw files (GitHub sources only) |
| Discovery | `discovery.js` | No | No |
| Capability check | `capabilities.js` | No | No |
| Porting | `porter.js` | Yes, through the host's agent | Whatever the host's provider uses |
| Validation | `validator.js` | No | No |
| Activation, rollback | `manager.js` | No | No |
| Update check | `manager.js`, `updates.js` | No | One commit lookup and one tree listing per repository |
| Context | `context.js` | No | No |

## Create a manager

```js
const agent = createAgent({
  appId: 'my-app',
  provider: 'opencode',               // any provider your app already uses
  permissionPolicy: { allowedTools: [], autoAllowTools: false },
});

const skills = createSkillManager({
  appId: 'my-app',
  namespace: 'default',               // optional tenant or profile
  agent,                              // optional; without it import and discovery still work
  capabilities: [/* see Capability registry */],
  storage: createFileSystemSkillStore({ root: '/path/to/app-data/skills' }),
  hostGuidance: 'Write steps for a desktop assistant that cannot run shell commands.',
});
```

`agent` can be a `createAgent()` runtime or any object with `complete({ prompt, signal })` that returns text (or `{ text, provider, model }`). Use a dedicated runtime for porting.

### Porting isolation (fail closed)

A porting turn sends untrusted skill text to a model, so the session must not be able to use tools. ACP permission callbacks alone are not enough: some providers run built-in tools without asking. For a `createAgent()` runtime the porting adapter therefore opens every attempt as a `skill-porting` session (see [SECURITY_MODEL.md](SECURITY_MODEL.md)):

1. the provider runs in a private, verified job (OpenCode: mandatory ask-gate config, private HOME and state, tested version). A provider without verified `skill-porting` security, a runtime with MCP servers, or a failed verification is refused with `PORTING_AGENT_NOT_ISOLATED`;
2. every tool request is rejected with `reject_once`. OpenCode then ends the turn as cancelled; the attempt fails with `PROVIDER_CANCELLED` and is retried with a repair note ("you have no tools") within `maxAttempts`;
3. the turn is discarded with `ISOLATION_BREACH` if a tool completes after rejection or without a request, if a tool starts without a request and never finishes, if files change in the job workspace, or if the provider's private state gains saved permissions, automations or jobs. Rejected attempts are counted in `isolation.denied_tool_attempts`;
4. the job is removed after every attempt.

After `PORTING_AGENT_NOT_ISOLATED`, `ISOLATION_BREACH` or `RATE_LIMITED`, the remaining skills of the job are not sent to the provider; the checkpoint lets `resumePort()` continue later.

OpenCode 2.5.1 is the only built-in provider with verified `skill-porting` security. Jobs run without the user's OpenCode login, so only the free models OpenCode offers without login are used. Enforcement is cooperative, not an OS sandbox.

## Import

```js
const source = await skills.importGithub({ repository: 'owner/repo', ref: 'v1.0.0', path: 'skills/example' });
const local = await skills.importLocal({ path: './my-skills' });
```

- Accepted GitHub forms: `owner/repo`, `github:owner/repo#ref`, `https://github.com/owner/repo`, `https://github.com/owner/repo/tree/<ref>/<path>`.
- Branches and tags resolve to a commit SHA. The snapshot records repository, ref, commit, paths, per-file SHA-256 and git blob hash, a manifest hash, the detected license and authors.
- Only the selected paths are read, plus LICENSE/NOTICE/AUTHORS files at the root and in parent folders.
- Scripts are listed (path, size, blob hash) but not downloaded unless `includeScripts: true`. They are never executed.
- Limits (defaults): 2000 files, 1 MiB per file, 20 MiB of text, 30 s per request, 180 s per import, 3 redirects. Redirects are only followed to `api.github.com` and `raw.githubusercontent.com`.
- GitHub rate limits raise `RATE_LIMITED` with `details.resetAt`. Private repositories need an auth adapter: `auth: { getHeaders: ({ host }) => ({ Authorization: 'Bearer …' }) }`. Headers are sent and never stored.
- Re-importing an unchanged source returns the existing snapshot.

## Discovery

```js
const catalog = await skills.discover(source);
```

A skill is a folder that contains `SKILL.md`. Other Markdown files are classified as references, templates, examples, agent definitions (`agents/*.md` with frontmatter) or documents. For each skill the catalog lists:

- frontmatter metadata (name, description, version, author, license, category, tags), parsed by a small YAML-subset reader that never executes tags or anchors
- owned files with roles, references with status (`ok`, `missing`, `outside_scope`), shared references used by several skills
- sub-skills (nested `SKILL.md`), related skills, related agent definitions
- requirements with evidence (file and line): tools, shell, filesystem, network, MCP tools, scripts and runtimes, browsers, credentials, external APIs. Mentions marked optional in the text are recorded as optional
- `profile` (`knowledge`, `host_data`, `external_runtime`) and `portability` (`knowledge_only`, `needs_host_data`, `needs_substitution`, `needs_external_service`)
- diagnostics: malformed frontmatter, missing references, circular references, duplicate ids (renamed deterministically, mirrors flagged)

Discovery is static analysis. It does not call the agent.

## Capability registry

The host declares what it can really do. The core does not invent business capabilities.

```js
capabilities: [
  { id: 'article.read', description: 'Read an article draft', permissions: ['read'], satisfies: ['filesystem:filesystem.read'] },
  { id: 'browser.read', description: 'Fetch and render a public page', permissions: ['read'], satisfies: ['network:network.fetch', 'browser:*'],
    inputSchema: { type: 'object', properties: { url: { type: 'string' } } }, limitations: ['Public pages only'] },
  { id: 'article.publish', description: 'Publish an article', permissions: ['write'] },
]
```

Fields: `id`, `description`, `inputSchema`, `outputSchema`, `permissions` (default `['read']`), `availability` (`available`, `degraded`, `unavailable`), `limitations`, `constraints`, `satisfies` (requirement ids this capability covers exactly; `*` suffix allowed). Any other field on the object is dropped, so handlers and secrets never reach storage or a prompt.

Mapping rules:

| Situation | Result |
|---|---|
| Host declared `satisfies` for the requirement | `compatible` |
| Agent proposed a registered, available, read-only capability | `partial` (substitution, needs review) |
| Agent proposed an unregistered capability | rejected, `unsupported`, violation `unknown_capability` |
| Capability is `unavailable` | `unsupported` |
| Capability needs permissions outside the porting policy (default `read` only) | `requires_review`, violation `permission_escalation`; it is not added to the skill |
| Nothing covers a required requirement | `unsupported`, listed in `missing_capabilities` |

A skill is `fully_compatible` only when every required requirement is `compatible`. See [Capability mapping in the README](../README.md#capability-mapping).

## Porting

```js
const preview = await skills.port({ source, skillIds: ['example-skill'] });
```

For each skill the engine builds a prompt with:

1. library rules (fixed, versioned as `PORTING_TEMPLATE_VERSION`)
2. host guidance (`hostGuidance`), placed below the rules
3. the output contract
4. a request block: skill metadata, static requirements with evidence, capability descriptors (`describeForAgent()`)
5. upstream files, redacted and fenced with a per-request nonce, within `sourceBudget` characters (default 60 000). Omitted or truncated files are reported in the preview

The agent answers with JSON: analysis, knowledge, instructions, decision rules, capability mappings, input and output schema, limitations, changes and coverage. The library then fills source, references (verbatim, hashed, for offline use), compatibility and provenance, verifies every mapping against the registry, and validates the document. Invalid output is retried (`maxAttempts`, default 2) with the validation errors as repair hints.

Each skill is ported and checkpointed on its own. A failure is recorded on that item; the batch continues. Jobs support `skills.cancel(jobId)` or an `AbortSignal`, and `skills.resumePort(jobId)` after a crash or restart.

Without an agent, `port()` returns items with status `provider_required` and creates no candidates. Nothing is simulated.

## Preview and activation

The preview lists, per skill: status, candidate version, compatibility, missing capabilities, every mapping with its reason, coverage of upstream sections, changes the agent made (`rewritten`, `removed`, `added`, `meaning_changed`, `substituted`), limitations, validation warnings, license, and for updates the diff against the active version and customization conflicts.

```js
await skills.activate(preview.id);                               // all ported items
await skills.activate(preview.id, { skillIds: ['example-skill'] });
await skills.activate({ skillId: 'example-skill', version: '3' });
await skills.rejectPreview(preview.id);
```

Activation re-validates the version against the current capabilities. Unknown or restricted licenses need `acknowledgeLicense: true`.

## Using skills in a turn

```js
await skills.bindWorkflow('weekly-report', { skills: ['example-skill', { id: 'other-skill', version: '2', references: 'auto' }], budget: 3000 });

const ctx = await skills.buildContext({ workflow: 'weekly-report', task: 'summarize last week' });
const session = await agent.createSession();
await session.run({ prompt: `${ctx.context}\n\n${userPrompt}` });
```

`buildContext()` selects skills by workflow, ids, pinned versions, category, tags or task; applies user customizations; and returns the context text plus `skills` (id, version, content hash, source commit), `missing_capabilities`, `warnings`, `omitted` parts and the budget used. Store the result to audit or reproduce a turn. Mandatory rules and user customizations are never cut; if they exceed the budget you get a `mandatory_exceeds_budget` warning, or `BUDGET_EXCEEDED` with `strictBudget: true`. It reads storage only: no network and no agent call.

## Events

`skills.on(name, listener)`: `progress`, `import.completed`, `port.completed`, `skill.activated`, `skill.rolled_back`, `update.available`, `update.checked`, and `event` for all of them. Payloads are JSON.

## Error codes

All errors are `SkillError` with a stable `code` and the runtime's `kind`: `SOURCE_INVALID`, `SOURCE_NOT_FOUND`, `SOURCE_TOO_LARGE`, `SOURCE_TOO_MANY_FILES`, `NETWORK_ERROR`, `RATE_LIMITED`, `AUTH_REQUIRED`, `TIMEOUT`, `REDIRECT_BLOCKED`, `PATH_UNSAFE`, `SKILL_NOT_FOUND`, `PROVIDER_REQUIRED`, `INVALID_MODEL_OUTPUT`, `VALIDATION_FAILED`, `CAPABILITY_INVALID`, `PERMISSION_ESCALATION`, `PORTING_AGENT_NOT_ISOLATED`, `ISOLATION_BREACH`, `CANCELLED`, `JOB_NOT_FOUND`, `PREVIEW_NOT_FOUND`, `VERSION_NOT_FOUND`, `ACTIVATION_BLOCKED`, `STORAGE_ERROR`, `STORAGE_CONFLICT`, `BUDGET_EXCEEDED`.

## Related documents

- [Native Skill schema](skill-schema.md)
- [Security model](skill-security.md)
- [Versioning and updates](skill-versioning.md)
- [Migration and adoption](skill-migration.md)
