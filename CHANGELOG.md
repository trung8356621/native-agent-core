# Changelog

## 0.2.0 — Unreleased (release review pending)

Skill Engine (optional, additive). Consumers that do not call it keep the 0.1.1 behavior.

- Add `createSkillManager()` to import community skills from public GitHub repositories (pinned to a commit) or local folders, with file hashes, license and author detection, size/count/time limits, safe paths and no code execution.
- Add discovery of skills, nested skills, agent definitions, references, scripts and runtime requirements, with duplicate, circular and missing-reference diagnostics. No AI call.
- Add a host capability registry and resolver. Agent-proposed mappings are verified; unknown capabilities and permission escalation are rejected.
- Add AI porting through the existing `createAgent()` runtime: fenced untrusted sources, source budget, JSON output contract, retry with repair, checkpoints, resume and cancellation. Porting sessions refuse MCP servers and tool auto-allow.
- Add the versioned Native Skill schema (1.0), validator (secrets, injection, scope fields, unexecutable instructions), previews, explicit activation with license gate, rejection, deactivation and rollback.
- Add update checks without AI calls, update porting into candidates, content/runtime/license impact, diffs, and user customizations kept apart from upstream content.
- Add a budgeted context builder that never cuts mandatory rules, and workflow bindings.
- Add in-memory and atomic filesystem stores with `appId`/`namespace` isolation, plus a documented custom store contract.
- Add a deterministic mock porting agent for tests and examples. It is not an AI model.
- Add TypeScript declarations, examples (`skill-import`, `skill-porting`, `skill-updates`, `custom-capabilities`), skill docs and 38 tests. No new runtime dependency.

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
