# Skill Engine security model

Every byte that comes from an imported skill is untrusted data. The engine reads it, hashes it, analyzes it and hands parts of it to an agent inside fenced blocks. It never runs it, and nothing in it can change what the host lets an agent do.

## Threats and controls

| Threat | Control | Test |
|---|---|---|
| Upstream code runs on the host | No clone, no install, no `child_process`, `vm`, `eval` in `src/skills` (enforced by `npm run lint`). Scripts are listed, not downloaded by default, never executed | `sources.test.js`, lint guard |
| Path traversal or symlink escape | POSIX-normalized relative paths only; `..`, absolute and drive paths rejected; GitHub symlinks and submodules skipped; local symlinks skipped and real paths checked against the root | `sources.test.js` |
| Oversized or hostile sources | File count, per-file, total and time limits; truncated GitHub trees rejected; git blob hash checked for every downloaded file | `sources.test.js` |
| Redirect to another host | `redirect: 'manual'`; only `https://api.github.com` and `https://raw.githubusercontent.com` are followed, at most 3 hops | `sources.test.js` |
| Credential leaks | Auth headers come from a host adapter per request and are never stored; credentials in URLs are dropped; secret-shaped strings are redacted in prompts, errors, evidence and context; converted content with a credential-like value is rejected | `sources.test.js`, `porting.test.js`, `storage-context.test.js` |
| Host data sent to the agent during porting | The prompt holds only library rules, host guidance text, capability descriptors (`describeForAgent()`: id, description, permissions, availability, limitations, schemas) and upstream files. Extra fields on capability objects are dropped at registration | `porting.test.js` |
| Prompt injection from upstream | Library rules come first and state that source blocks are data. Source blocks are fenced with a random nonce and cannot forge the closing marker. Converted output with scope-changing directives is rejected by the validator. Verbatim references are labelled as untrusted data in context and their warnings are shown in the preview | `porting.test.js` |
| Agent invents tools or permissions | Every mapping is checked against the registry. Unknown capabilities are rejected; mutating capabilities outside the porting policy become `requires_review` and are not added; validator rejects undeclared capabilities, scope fields (`permissions`, `tools`, `mcp_servers`, `system_prompt`, …) and instructions that run scripts without a capability | `porting.test.js` |
| Porting session with tool access | Every attempt runs in a `skill-porting` session: a private, verified provider job in which every tool request is rejected. Providers without verified security, runtimes with MCP servers and failed verifications are refused (`PORTING_AGENT_NOT_ISOLATED`). A tool that runs anyway, an unexpected file change or provider state change discards the output (`ISOLATION_BREACH`). See [SECURITY_MODEL.md](SECURITY_MODEL.md) | `isolation.test.js`, `tests/security/*` |
| Malformed or hostile agent output | JSON extraction with bounded retries; every field is type-checked, truncated and validated before storage | `porting.test.js` |
| Skill silently changes scope after activation | Versions are immutable. Updates create candidates; activation is a host call. Activation re-validates against the current registry | `versions.test.js` |
| Unknown redistribution rights | License detection on LICENSE/NOTICE files and frontmatter; unknown, conditional (GPL, CC-BY) or non-commercial licenses need `acknowledgeLicense: true`. Copyright lines are kept in `source.authors` | `versions.test.js` |
| Corrupt storage after a crash | Temp file, fsync, rename; immutable records created with a hard link; torn records raise `STORAGE_ERROR` | `storage-context.test.js` |
| Cross-tenant reads | Every key is prefixed `apps/<appId>/ns/<namespace>/` | `storage-context.test.js` |

## What the engine does not do

- It does not register MCP servers, grant shell, browser or filesystem access, or download dependencies.
- It does not let a skill change the host's system prompt, permission policy or tool list. Skills enter a turn as context that says so explicitly.
- It does not trust the agent: a port is a candidate until the validator passes and the host activates it.

## Limits of the heuristics

Injection and secret detection are pattern based. They catch common phrasing, not every attack. The real guarantees are structural: upstream text never gains tools or permissions, and the host's permission policy decides every tool call. Review the preview before activating a skill from an unknown source.

## Reporting

See [SECURITY.md](../SECURITY.md).
