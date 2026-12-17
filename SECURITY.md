# Security

## Supported versions

Security fixes are considered for the latest `0.2.x` release. `0.1.x` is no longer maintained once 0.2.0 is released.

## Reporting

Report a vulnerability privately to the repository owner through GitHub. Do not open a public issue that contains a credential, token, cookie, private prompt or a working bypass.

## What the library enforces

- **Execution profiles.** `skill-porting` rejects every tool request; `restricted` decides each request with the permission engine; `standard` keeps the 0.1.x behavior. See [docs/SECURITY_MODEL.md](docs/SECURITY_MODEL.md).
- **Private provider jobs.** Secured profiles run the provider with a private HOME, configuration, data and temp directory, a mandatory permission configuration, an environment allowlist and a pinned, tested version. The job is verified before use and removed afterwards. The user's real provider configuration and database are never modified.
- **Permission engine.** Provider restriction, profile and mandatory sensitive-file exclusions are evaluated before any application rule and are never offered to the host. Persistent decisions are application rules; the library never selects a provider's `allow_always` or `reject_always`. See [docs/PERMISSIONS.md](docs/PERMISSIONS.md).
- **Detection.** Tool calls are correlated by id; a tool that completes after rejection or without a request, unexpected workspace changes and unexpected provider state changes discard the turn.
- **Credentials.** The library does not store credentials and does not read provider tokens. Child-process environments drop paid-provider API keys (secured jobs use an allowlist). Security events and errors redact secrets.
- **Skills.** Imported skill content is data: never executed, never able to grant permissions. See [docs/skill-security.md](docs/skill-security.md).

## What it does not enforce

Secured profiles are **cooperative enforcement**, not an OS sandbox, container or process isolation. The provider process runs with the user's rights and has network access. A provider that executes a tool without asking may be detected after the fact but is not prevented. Do not rely on a secured profile as the only boundary for hostile code, and do not send confidential data to free models.

## Tests

Unit and integration tests use a local mock agent and never call a real provider. Real-provider canaries are run manually (free OpenCode models; Antigravity with the existing sign-in) against disposable files only, and each case gets a machine-checked PASS, FAIL, BLOCKED or INCONCLUSIVE verdict.
