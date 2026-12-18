# Native Skill schema 1.1

Schema 1.1 is schema 1.0 plus three optional layers — `knowledge_base`, `requirements` and `execution` — described in [skill-ecosystem.md](skill-ecosystem.md). Every 1.0 field below keeps its meaning. `SUPPORTED_SCHEMA_VERSIONS` is `['1.0', '1.1']`; 1.0 documents are migrated in memory when their layers are needed and are never rewritten in storage.

| 1.1 field | Meaning |
|---|---|
| `knowledge_base.sections[]` | Typed, traceable knowledge (`type`, `title`, `content`, `origin`, `status`, `source_refs`, `capabilities`, `evidence_required`, `depends_on`, `topics`, `stage`, `mandatory`) |
| `knowledge_base.gaps[]` | Dropped, unsupported, missing, truncated or rejected content (`kind`, `item`, `note`) |
| `requirements.items[]` | Functional needs as host capability tags (`capability` or unverified `proposed_capability`, `level`, `access`, `data`, `original[]`, `purpose`, `enables`, `when_missing`, `knowledge_refs`, `mechanism`) |
| `requirements.groups[]` | `anyOf` / `allOf` compositions of requirement ids |
| `execution.steps[]` | Ordered steps with the requirement ids they need (`mode`: `executable` or `guidance_only`) |

Executable fields are not allowed in requirements (`adapter`, `command`, `endpoint`, `install`, `mcp_server`, `script`, `credentials`, `permissions`, …); the validator reports them as `forbidden_field`, and requirement derivation drops them.

The sections below document the 1.0 fields.

A Native Skill version is one JSON document. It is stored immutably and used without the upstream source or an AI call. The JSON Schema is exported as `skills.NATIVE_SKILL_JSON_SCHEMA`; the TypeScript type is `NativeSkill` in `src/index.d.ts`.

`validateNativeSkill(doc, { registry, snapshot, catalogSkill, policy })` applies the schema plus semantic checks that JSON Schema cannot express.

## Fields

| Field | Filled by | Meaning |
|---|---|---|
| `schema_version` | library | `"1.0"` |
| `id` | library | Skill id from discovery (lowercase slug) |
| `name`, `description`, `category`, `tags` | agent, falls back to discovery | Display metadata |
| `source` | library | `kind`, `repository`, `ref`, `commit_sha`, `path`, `entry`, `content_hash` (hash of the skill's tracked files), `manifest_hash`, `snapshot_id`, `license` (SPDX or null), `authors` |
| `native_version` | library | Positive integer as a string, per skill |
| `analysis` | agent | `goal`, `expertise`, `methodology`, `steps`, `assumptions` |
| `knowledge[]` | agent | `{ id, title, content, source_refs, mandatory }` |
| `instructions[]` | agent | `{ id, order, text, capability_ids, mandatory, source_refs }` |
| `decision_rules[]` | agent | `{ id, condition, action, mandatory, source_refs }` |
| `required_capabilities`, `optional_capabilities` | library | Registered capability ids the skill uses, from verified mappings |
| `capability_mappings[]` | library (agent proposals verified) | `{ requirement_id, kind, required, capability_id, status, handling, reason, verified_by, source }` |
| `input_schema`, `output_schema` | agent | JSON Schema objects |
| `references[]` | library | Verbatim upstream reference files: `{ id, path, title, content_hash, size, load, shared, content }` |
| `limitations[]` | agent + library | Includes every unsupported required requirement |
| `changes[]` | agent | `{ type, description, source_ref }`; type is `rewritten`, `removed`, `added`, `meaning_changed` or `substituted` |
| `coverage[]` | agent | `{ item, status, note }` per upstream section or requirement; status is `covered`, `partial` or `dropped` |
| `compatibility` | library | `status`, `fully_compatible`, `missing_capabilities`, `violations`, `coverage` counts, `profile`, `portability` |
| `provenance` | library | See below |

### Provenance

| Field | Meaning |
|---|---|
| `source_commit`, `source_manifest_hash`, `source_content_hash` | Exact upstream input |
| `native_version`, `parent_version` | This version and the active version it was ported from (updates) |
| `provider`, `model` | Reported by the porting agent, when known |
| `porting_template_version` | Version of the library porting rules and output contract |
| `engine_version` | Skill Engine version |
| `ported_at` | ISO timestamp |
| `capability_fingerprint` | Hash of the host capability registry at porting time |
| `job_id` | Porting job |
| `validation` | `{ valid, errors, warnings, attempt }` |

Provenance never contains credentials, auth headers or host data.

## Validation rules

Errors (the version is rejected):

- structure, types, lengths, unique item ids, at least one knowledge item, instruction or rule
- top-level fields that would change execution scope: `permissions`, `grant(s)`, `tools`, `allowed_tools`, `mcp_servers`, `system_prompt`, `shell`, `execute`, `hooks`, `install`
- capability ids that are not registered, not declared in `required_capabilities`/`optional_capabilities`, or need permissions outside the policy (`permission_escalation`)
- instructions that ask to run a script, shell or tool without a mapped capability (`unexecutable_instruction`)
- `compatibility.fully_compatible` with missing capabilities
- reference paths not in the snapshot or with a wrong hash; `source.commit_sha` or `manifest_hash` that do not match the snapshot; `source.content_hash` that does not match discovery
- injection-like directives or credential-like values in converted fields (`knowledge`, `instructions`, `decision_rules`, `limitations`, `description`)

Warnings (the version can still be activated):

- unknown license, unavailable capability, changed capability fingerprint
- injection-like phrases or credential-like values inside verbatim references (they are redacted and delivered as untrusted data)
- `source_refs` that point outside the snapshot

## Example (abridged)

```json
{
  "schema_version": "1.0",
  "id": "meeting-notes",
  "name": "meeting-notes",
  "description": "Turn a meeting transcript into decisions, action items and open questions.",
  "category": "productivity",
  "tags": ["meetings", "summary"],
  "source": { "kind": "github", "repository": "owner/repo", "ref": "main", "commit_sha": "…40 hex…", "path": "skills/meeting-notes", "entry": "skills/meeting-notes/SKILL.md", "content_hash": "…", "manifest_hash": "…", "snapshot_id": "snap_…", "license": "MIT", "authors": ["…"] },
  "native_version": "1",
  "knowledge": [{ "id": "k-background", "title": "Background", "content": "Good notes separate what was decided from what was only discussed.", "source_refs": ["skills/meeting-notes/SKILL.md"], "mandatory": false }],
  "instructions": [{ "id": "i-1", "order": 1, "text": "Read the full transcript before writing anything.", "capability_ids": ["transcript.read"], "mandatory": false, "source_refs": ["skills/meeting-notes/SKILL.md"] }],
  "decision_rules": [{ "id": "r-unowned", "condition": "nobody owns an action item", "action": "mark it unassigned and add it to open questions", "mandatory": true, "source_refs": [] }],
  "required_capabilities": ["transcript.read"],
  "optional_capabilities": [],
  "capability_mappings": [{ "requirement_id": "filesystem:filesystem.read", "kind": "filesystem", "required": true, "capability_id": null, "status": "compatible", "handling": "knowledge_only", "reason": "Bundled skill references are delivered by the Skill Engine context builder.", "verified_by": "library", "source": "static" }],
  "input_schema": { "type": "object", "properties": { "transcript": { "type": "string" } } },
  "output_schema": { "type": "object", "properties": { "decisions": { "type": "array" } } },
  "references": [{ "id": "ref-references-format", "path": "skills/meeting-notes/references/format.md", "title": "Note format", "content_hash": "…", "size": 120, "load": "on_demand", "shared": false, "content": "…" }],
  "limitations": [],
  "changes": [],
  "coverage": [{ "item": "Method", "status": "covered", "note": "" }],
  "compatibility": { "status": "compatible", "fully_compatible": true, "missing_capabilities": [], "violations": [], "coverage": { "covered": 3, "partial": 0, "dropped": 0 }, "profile": "knowledge", "portability": "knowledge_only" },
  "provenance": { "source_commit": "…", "source_manifest_hash": "…", "source_content_hash": "…", "native_version": "1", "parent_version": null, "provider": "opencode", "model": null, "porting_template_version": "1.0.0", "engine_version": "0.2.0", "ported_at": "2026-12-17T00:00:00.000Z", "capability_fingerprint": "cap_…", "job_id": "job_…", "validation": { "valid": true, "errors": 0, "warnings": 0, "attempt": 1 } }
}
```

## Compatibility of the schema

`schema_version` changes only with an incompatible change. New optional fields may appear in 1.x; readers should ignore unknown fields. Hosts that store versions themselves should keep the whole document, including `references`, so a version stays usable offline.
