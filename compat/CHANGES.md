# Public contract changes

Every baseline update and every deprecation is recorded here. See [docs/COMPATIBILITY.md](../docs/COMPATIBILITY.md).

## Contract 1 — baseline `v0.2.0` (accepted 2026-12-18)

First recorded baseline. Covers the 0.2.0 public exports, including the additions of this release over
commit `5ba9725`: provider authentication (`createProviderAuth`, agent auth methods, state enums,
`AUTH_EVENTS`), machine-readable errors (`ERROR_CODES`, `NativeAgentError`, `errorInfo`), structured output
(`parseStructuredOutput`, `validateSchema`), provider preferences and `compatibility`. Compared with
`5ba9725`: 38 additive changes, 0 breaking.

Deprecations: none.
