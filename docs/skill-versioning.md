# Versioning and updates

## Records

Each skill has, inside its `appId`/`namespace` scope:

| Record | Key | Mutable |
|---|---|---|
| Upstream snapshot | `snapshots/<snapshotId>` | No |
| Native version | `skills/<id>/versions/<n>` | No |
| Compatibility report | `skills/<id>/reports/<n>` | No |
| State (active, previous, candidates, rejected, next version, source tracking, last update check) | `skills/<id>/state` | Yes |
| User customizations | `skills/<id>/customizations` | Yes |
| Update metadata | `skills/<id>/updates` | Yes |
| Jobs, previews, workflow bindings | `jobs/…`, `previews/…`, `workflows/…` | Yes |

Version numbers are per skill and increase by one for every candidate, including rejected ones.

## Lifecycle

```mermaid
stateDiagram-v2
  [*] --> candidate: port() / prepareUpdate()
  candidate --> active: activate()
  candidate --> rejected: rejectPreview()
  active --> previous: activate(newer) / rollback()
  previous --> active: rollback(version)
  active --> previous: deactivate()
```

Nothing is deleted. `rollback(id)` returns to the last previous version; `rollback(id, version)` to any stored version.

## Checking for updates

```js
const results = await skills.checkUpdates();            // all installed skills
const one = await skills.checkUpdates({ skillIds: ['x'] });
```

For GitHub sources the check makes one commit lookup per repository and ref, and one tree listing when the commit changed. It downloads no files and calls no agent. For local sources it re-hashes the folder.

Each changed file gets an impact:

| Impact | Files | Effect on status |
|---|---|---|
| `content` | `SKILL.md`, references, templates, docs the skill uses, shared references | `update_available` |
| `license` | LICENSE/NOTICE in the skill folder or its parents | `update_available` (with `license_changed`) |
| `runtime` | Scripts the skill referenced | reported, `unaffected_change` on its own |
| `none` | README, images, unrelated folders | `unaffected_change` |

Statuses: `up_to_date`, `up_to_date_newer_commit`, `update_available`, `unaffected_change`, `removed_upstream`, `pinned` (source was a commit SHA), `error`. The host decides when to check; the library has no scheduler.

## Porting an update

```js
const preview = await skills.prepareUpdate('x');
```

1. Import the new snapshot for the skill's folder and its shared references.
2. Compare old and new snapshots. With no `content` or `license` change it returns `{ status: 'no_relevant_change' }` and makes no agent call.
3. Send the agent the previous Native Skill (without reference bodies), the upstream diff (line diff per changed file, size-capped) and the new sources, in update mode.
4. Store a new candidate with `provenance.parent_version`.
5. Return a preview with `diff` (added, removed, modified items per section; capability changes; compatibility change), `conflicts` with user customizations, and `upstream_changes`.
6. The active version stays active until the host calls `activate()`.

If the agent fails, the job is `failed`, the active version is unchanged, and `resumePort(jobId)` retries.

## Customizations

```js
await skills.customize('x', {
  disabled_items: ['i-3'],
  overrides: { 'r-2': { action: 'Escalate to the editor.' } },
  extra_rules: [{ condition: 'the draft is a press release', action: 'keep it under 400 words' }],
  notes: 'House style: British spelling.',
});
```

Customizations live in their own record and are applied when context is built, so they survive updates and rollbacks. Disabling a mandatory item produces a context warning. When an update removes or changes an item that a customization targets, the preview lists a conflict; nothing is removed automatically.
