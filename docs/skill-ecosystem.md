# Skill ecosystem: knowledge, requirements and execution

The Skill Engine ports community skills (for example `SKILL.md` repositories) into versioned native
skill documents. Version 0.2.0 separates every ported skill into three independent layers so that
professional knowledge stays useful even when the host cannot run every procedure the source
describes, and so that connecting a new tool improves a skill **without porting it again**.

```
            ┌──────────────────────────────┐
 SKILL.md ─►│ port (AI, once per version)  │──► native skill document (schema 1.1)
            └──────────────────────────────┘          │
                                                      ├── knowledge_base   what the skill knows
                                                      ├── requirements     what evidence/tools it needs
                                                      └── execution        which steps could run, given tools

 host taxonomy (capability tags) ─┐
 host tool registry + state ──────┼──► deterministic matcher (no AI) ──► readiness, demand, context
 user / site / permissions ───────┘
```

Native Agent Core stays generic. It ships **no** capability tags, vendor catalogs or domain rules.
The host application declares its own taxonomy and tools (see `examples/skill-ecosystem`).

## 1. Knowledge layer

`knowledge_base.sections[]` keeps the professional content of the source:

| Field | Meaning |
|---|---|
| `type` | `principle`, `methodology`, `decision_tree`, `diagnostic`, `criteria`, `threshold`, `formula`, `workflow`, `best_practice`, `data_requirement`, `interpretation`, `alternative`, `limitation`, `example`, `reference`, `other` |
| `origin` | `source` (preserved upstream knowledge), `adaptation` (rewritten by the porting model), `host_interpretation` (how this host applies it) |
| `status` | `preserved`, `adapted`, `unsupported_execution`, `missing_source`, `truncated`, `rejected` |
| `source_refs` | upstream paths (and lines) the section is traceable to |
| `capabilities` | capability tags the section talks about (for retrieval and evidence) |
| `evidence_required` | evidence the method needs before a conclusion can be stated |
| `depends_on` | other section ids this one builds on |

`knowledge_base.gaps[]` records what could not be kept: content dropped by the port, upstream
instructions that cannot execute in this host, source files not sent to the model (budget),
truncated files and sections rejected by the injection scanner.

Rules enforced by the porting template and the validator:

- Knowledge is never removed because a tool is missing. A method that needs URL inspection keeps
  its diagnostic steps; the agent can say which evidence is required and that it is missing.
- Knowledge never claims a measurement or observation was made.
- Imported knowledge is reference material. `resolveKnowledgeContext()` prefixes it with a header
  saying so; it cannot change host instructions, permissions or security profiles.
- Sections that try to change scope (override instructions, register tools, grant access) are
  rejected into `gaps` with kind `rejected`.

Schema 1.0 documents are migrated **in memory** (`deriveKnowledgeLayer`): `knowledge`,
`decision_rules`, `analysis` and `limitations` become sections, host-bound `instructions` become
`workflow` sections with origin `host_interpretation`, and coverage/violations become gaps. Stored
1.0 versions are never rewritten.

## 2. Capability tags (host taxonomy)

A capability tag names a functional contract, not a product: `page.fetch`, `traffic.history`,
`records.write`. The host registers definitions with `createCapabilityTaxonomy()`:

```js
const taxonomy = createCapabilityTaxonomy([
  {
    id: 'traffic.history', display_name: 'Traffic history', category: 'analytics',
    version: '1.2', access: ['read'], operations: ['period_comparison'],
    data: { mode: 'historical', granularity: ['daily', 'monthly'], max_age_days: 45 },
    aliases: ['visits.history'], related: ['traffic.import'],
    detect: { terms: ['traffic report'], files: ['traffic_export.py'], requirement_ids: ['api:analytics'] },
  },
]);
```

Supported: stable ids, display names, descriptions, categories, aliases (conflicts throw
`CAPABILITY_CONFLICT`), versioned contracts (`major.minor`; same major and minor ≥ required
satisfies), inputs/outputs, data mode (`live`, `historical`, `snapshot`, `any`), granularity and
maximum age, operations, read/write access, scope (`global`, `account`, `site`, `resource`),
constraints, related capabilities, provenance and deprecation with `replaced_by` (followed for up
to five hops).

Names are not contracts. A provider that only has historical data does not satisfy a `live`
requirement; a read-only provider does not satisfy a write requirement; a CSV import that provides
history cannot provide live inspection. These rules are what keep "synced data" and "live API"
tools apart even when they share a vendor name.

### Proposals

During porting the model may suggest a tag that the taxonomy does not have. It is stored as an
**unverified proposal** (`taxonomy.propose`), never as a definition. Requirements that use it
resolve to `requires_review` until the host approves (`approveProposal`) or rejects it.

## 3. Requirements layer

`requirements.items[]` describe what evidence and functions the skill needs:

| Field | Meaning |
|---|---|
| `capability` / `proposed_capability` | taxonomy tag, or an unverified suggestion |
| `level` | `required`, `recommended`, `optional`, `conditional` (`condition` text) |
| `access` | `read` or `write` |
| `data` | mode, granularity, maximum age |
| `original[]` | upstream names (tool, API, script, product) kept as references |
| `purpose`, `enables`, `when_missing` | plain-language explanation for review UIs |
| `knowledge_refs` | knowledge sections that depend on this requirement |
| `mechanism` | upstream execution detail (runtime, shell, credential, local file output, unmapped bundled script): shown for review, not counted as a missing capability |

`requirements.groups[]` composes requirements with `anyOf` (one member is enough) and `allOf`.

Imported content **cannot** carry executable fields. `adapter`, `handler`, `command(s)`,
`endpoint`, `url`, `install`, `mcp_server(s)`, `script`, `run`, `exec`, `env`, `credentials`,
`api_key`, `token`, `permissions` and `grant` are dropped (`requirements.rejected`) and reported by
the validator as `requirement_field_dropped`. Nothing in a skill can register a tool, grant a
permission, enable network access, install a dependency, register an MCP server or run a script.

Requirements come from three sources, merged by capability and access:

1. `tool_requirements` returned by the porting agent (schema 1.1 template);
2. static discovery of the source (scripts, APIs, MCP tool names, CLI programs, files) mapped
   through taxonomy `detect` hints, the original name kept;
3. for 1.0 documents, the stored capability mappings and limitation mentions.

## 4. Tools and connection state

Tools are host-registered providers of capabilities:

```js
const tools = createToolRegistry([
  { id: 'native.analytics', name: 'Built-in analytics', kind: 'native', implementation: 'implemented', cost: 'included',
    requires_auth: true, provides: [{ capability: 'traffic.history', version: '1.2', data: { mode: 'historical' } }] },
  { id: 'vendor.analytics', name: 'Vendor analytics', kind: 'service', implementation: 'suggested', cost: 'paid',
    provides: [{ capability: 'traffic.history' }] },
]);
tools.setState('native.analytics', { connection: 'connected', authorized: true, granted_access: ['read'] }, { userId, siteId });
```

- `implementation`: only `implemented` tools can satisfy a requirement. `planned` and `suggested`
  entries are listed as options, never as available.
- `cost`: `free`, `included`, `paid`, `unknown`.
- State is scoped by user and site (lookup order user+site, user, site, global). One account's or
  one website's state never applies to another.
- State: `connection` (`connected`, `disconnected`, `expired`, `not_configured`, `error`,
  `not_required`, `unknown`), `authorized`, `granted_access`, `enabled`, per-capability `data`
  availability with `as_of`, `expires_at`, `message`.

## 5. Deterministic matching

`resolveSkillRequirements()` needs no AI call. For each requirement it returns:
`requirement_id`, `capability`, `state`, `matching_tools`, `selected_tool`, `alternative_tools`,
`suggested_tools`, `missing`, `reason`, `limitations`, `required_permissions` and a
`remediation` code (`connect`, `reconnect`, `grant_access`, `integrate`, `provide_data`,
`refresh_data`, `review_tag`, …).

States: `available`, `partial`, `missing`, `disconnected`, `unauthorized`, `stale`,
`incompatible`, `unsupported`, `requires_review`, `disabled`.

Selection is deterministic: best state, then contract fit, then host preferences
(`preferences.order`, `preferences.byCapability`), then cost (free/included before unknown before
paid), implementation, kind and id. A paid tool is never chosen over an available free or included
one unless the host prefers it explicitly. **Matching never executes a tool**; authorization to
run stays with the host's permission engine.

## 6. Readiness

`computeReadiness()` reports independent dimensions instead of one "compatible" flag:

| Dimension | Values |
|---|---|
| knowledge | `available`, `partial` (gaps), `empty` |
| capabilities | counts per level, unresolved, upstream mechanisms, `coverage {satisfied, total, basis}` |
| execution.analysis | `ready`, `limited`, `advisory_only`, `blocked` |
| execution.write | `not_applicable`, `ready`, `limited`, `unavailable`, `blocked` |
| security | `approved`, `awaiting_review`, `blocked`, `rejected`, `inactive` |
| data | `ready`, `missing`, `stale`, `unknown`, `not_applicable` |

Labels: `knowledge_available`, `ready_for_analysis`, `ready_with_limitations`,
`missing_required_data`, `missing_required_tools`, `requires_permission`, `advisory_only`,
`blocked`, `awaiting_review`, `disabled`.

There are no percentages. `coverage` is an explicit count: required, non-mechanism requirements
whose selected tool is fully available now, over all required, non-mechanism requirements; partial
or stale matches are not counted. Missing evidence is never represented as a passed check.

## 7. Dynamic rematching

`createSkillEcosystem({ taxonomy, tools, manager, preferences })` listens to:

| Event | Reason |
|---|---|
| tool registered / removed | `tool_registered`, `tool_removed` |
| connection, authorization, permission, expiry, data availability | `connection_changed`, `authorization_changed`, `permissions_changed`, `connection_expired`, `data_availability_changed` |
| taxonomy change (contract, alias, deprecation) | taxonomy `change` reason |
| skill activated, deactivated, rolled back, ported | `skill_updated`, `skill_deactivated`, `skill_rolled_back`, `port_completed` |
| application start | `application_started` (`ecosystem.start()`) |

Each change increments `revision` and emits `readiness.changed`; cached layers are reused, so a
recomputation is a pure function of the stored skill and the current host state. Site mapping
changes are state changes in a new scope (`siteId`).

## 8. Knowledge context

`ecosystem.knowledgeContext(query, context)` selects knowledge for one task instead of injecting
whole skills:

- query by `task`, `skillIds`, `capabilities`, `topics`, `domain`, `stage`, `intent`, `types`,
  `availableData`, with a token `budget` and `maxSections`;
- lexical scoring (BM25-style over titles, topics and content) plus type and capability boosts — local and
  deterministic, no embeddings or vector store;
- duplicate sections across skills are removed by content hash;
- the result lists `selected` sections, `methodology`, `required_evidence`, available and missing
  capabilities, limitations, source and version per skill, `omitted` sections and the budget used.
  The prompt text names only the missing **required** capabilities and those the selected sections
  refer to; the structured result keeps the full list;
- only active skills are used unless `includeCandidates` is set; deactivated skills never are.

## 9. Update lifecycle

`SkillManager.checkUpdates()` compares the upstream commit and per-file hashes of the tracked
paths — no AI call. Results: `up_to_date`, `update_available`, `unaffected_change`,
`removed_upstream`, `pinned`, `error`. `prepareUpdate()` ports only skills whose tracked content
changed, into a new **candidate**; the active version keeps working until a reviewer activates the
candidate. `ecosystem.compareVersions()` (`diffSkillLayers`) shows added, removed and changed
knowledge, added or removed requirements, level changes, new write access and unverified tags, and
readiness before/after. `rollback()` returns to any stored version; `deactivate()` keeps the skill
installed (lifecycle `inactive`); `uninstall()` hides it without deleting versions.

## 10. Host responsibilities

- Define the taxonomy and tool catalog from functionality that really exists.
- Keep suggested products as `suggested`; do not show connection actions for them.
- Feed connection, authorization and data state per user and site.
- Decide execution separately: readiness says a tool *could* serve a requirement, never that it
  may run.
- Treat retrieved knowledge as untrusted reference material in prompts.

See `examples/skill-ecosystem/index.js` for a runnable, provider-free walkthrough.
