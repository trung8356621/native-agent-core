# Adopting the Skill Engine (0.1.x → 0.2.0)

## What changes

0.2.0 has breaking changes outside the Skill Engine (the removed `fosta` provider, `reject_once`-only rejections, `verifyIsolation()` semantics, porting through the `skill-porting` profile). See [MIGRATION_0.2.md](MIGRATION_0.2.md). Apart from those:

- `createAgent()` keeps its default (`standard` profile) behavior and signatures.
- The Skill Engine is loaded as `require('…').skills` and a few top-level helpers (`createSkillManager`, `createCapabilityRegistry`, `createInMemorySkillStore`, `createFileSystemSkillStore`, `createMockPortingAgent`, `SkillError`). They are new names; none replaces an old one.
- No new runtime dependency. Node.js 20 or newer, as before.
- The bundled fake ACP agent (`examples/shared/fake-acp-agent.js`) now also answers porting prompts with a deterministic mock port. Prompts without the porting marker get the same replies as before.

## Steps for a host application

1. **Declare capabilities.** List what your app can really do for an agent, with read/write permissions. Add `satisfies` for exact matches you are sure about (for example `network:network.fetch`).
2. **Choose storage.** `createFileSystemSkillStore({ root })` under your app data folder for Node.js and Electron, or implement `get`, `put(key, value, { ifAbsent })`, `delete`, `list(prefix)` over your database or API.
3. **Create a porting agent.** A separate `createAgent()` runtime with no MCP servers. Porting opens `skill-porting` sessions, so the provider must have verified security for that profile (OpenCode 2.5.1 today).
4. **Write host guidance.** Product-specific porting advice goes in `hostGuidance`, not in the library.
5. **Build the UI flow.** Import → discover → pick skills → port → show the preview (compatibility, missing capabilities, changes, license) → activate on user confirmation.
6. **Use skills in turns.** Bind skills to workflows and call `buildContext()` before a turn. Store `skills` and `hash` from the result for audit.
7. **Schedule update checks** if you want them (on start, daily, or on demand) with `checkUpdates()`, then `prepareUpdate()` when the user asks.

## Electron

The Skill Engine runs in the main process (or a utility process) like the rest of the library. It does not import Electron. Keep the store under `app.getPath('userData')`. Do not run imports in a renderer.

## Migrating hand-written skills

If your app already has prompt files that act as skills, put each in a folder with a `SKILL.md` (YAML frontmatter `name` and `description`, Markdown body) and import the parent folder with `importLocal()`. They get the same versioning, validation and context budget as community skills.

## What 0.2.0 does not provide

- Semantic quality checks of an AI port. The tests use a deterministic mock; review real ports before activating them.
- A scheduler, a server, or a UI.
- Execution of upstream scripts. Steps that need them are mapped to host capabilities or reported as limitations.
