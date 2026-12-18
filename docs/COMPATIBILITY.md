# Compatibility policy

Native Agent Core keeps evolving while applications built on it keep working. This document defines what is
covered by the public contract, how changes are classified, and how the guarantees are enforced.

## The contract

Contract version **1** was accepted with release 0.2.0 (baseline `compat/baselines/v0.2.0.json`). It covers:

| Area | Covered |
|---|---|
| Public exports | Names and kinds exported by the package entry point, public class methods, frozen constants (state enums, error codes, auth events, profiles, operations) |
| Method signatures | Existing parameters keep their position, meaning and defaults |
| Input and output schemas | Existing fields keep their names, types and semantics |
| Structured output | `parseStructuredOutput()` result shape and the `invalid_structured_output` error |
| Streaming events | Event `type` names and existing payload fields (`EVENT_TYPES`, `AUTH_EVENTS`) |
| Error codes | `ERROR_CODES` values, `NativeAgentError` fields (`code`, `kind`, `retryable`, `action`, `details`) and legacy `kind` values |
| Configuration | Option names accepted by `createAgent()`, `createProviderAuth()`, `createPermissionEngine()`, `createSkillManager()` |
| Capability contracts | Capability registry entries, requirement ids and resolution statuses |
| Authentication | Four state dimensions and their values, event names, logout scopes, confirmation rule for global logout |
| Permission behavior | Default deny; an existing consumer never gains a permission through an upgrade |
| TypeScript | Declarations in `src/index.d.ts` compile for existing consumer code under `--strict` |
| Legacy deep paths | `src/acp/*`, `src/providers/*`, `src/runtime/*` modules imported by existing hosts (listed in `compatibility.LEGACY_DEEP_PATHS`) |

Not covered: internal modules not listed above, log text, human-readable messages (including localized ones),
timing, process layout, and the exact wording of diagnostics.

## Compatible changes (minor and patch releases)

Allowed without a new contract version:

- New exports, methods, classes, constants and enum values that consumers are not required to handle.
- New optional parameters and options with defaults that preserve current behavior.
- New optional fields in results and events.
- New event types (consumers must ignore unknown events).
- New error codes for new failure modes. Existing failures keep their codes.
- Internal rewrites.

Behavior changes must be opt-in. A new feature that would widen what an existing consumer can do (tools,
network, filesystem, accounts) must stay disabled until the consumer enables it.

Consumers are expected to: ignore unknown fields and event types, treat unknown enum values as `unknown`, and
handle `NativeAgentError` by `code`.

## Breaking changes

A breaking change is any removal, rename, type change, semantic change or stricter validation of a covered
item, and any change that grants an existing consumer more permissions. It requires all of:

1. A new contract version (`CONTRACT_VERSION`), with the old contract still served by a compatibility adapter
   where practical.
2. A deprecation notice in the previous minor release (runtime warning or documentation) and an entry in
   `compat/CHANGES.md`.
3. Migration documentation (`docs/MIGRATION_*.md`).
4. A release that is explicitly marked as breaking (a major version after 1.0; a new minor version before 1.0).

## Enforcement

| Check | Command | CI job |
|---|---|---|
| API snapshot compared with every supported baseline | `npm run compat` | `compatibility` |
| Installed package (after `npm pack`) compared with the baselines | `node scripts/compat-check.js --package <dir>` | `compatibility` |
| Runtime behavior of three independent consumers (generic Node.js, SEO-style, RPA-style) against the installed package | `NAC_PACKAGE=<dir> node tests/compat/consumers/<name>.js` | `compatibility` |
| TypeScript consumer compiled with `tsc --strict` against the installed declarations | see CI | `compatibility` |
| Contract unit tests | `npm test` | `library` |

The consumer fixtures are synthetic: they use only public exports and contain no private business logic.

## Updating a baseline

Baselines are never regenerated automatically.

1. `node scripts/compat-check.js --write-candidate` writes `compat/candidate.json`. It never touches a
   baseline.
2. Review the difference. Additive changes only extend the snapshot; anything reported as breaking needs the
   breaking-change process above.
3. A new baseline is added by copying the reviewed candidate to `compat/baselines/<version>.json` and listing
   it in `compat/supported.json` in a dedicated commit, with an entry in `compat/CHANGES.md`. Supported
   baselines are removed only in a breaking release.
