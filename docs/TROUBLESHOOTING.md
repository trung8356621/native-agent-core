# Troubleshooting

| Symptom | Check |
|---|---|
| `Cannot find module '@trung8356621/native-agent-core'` | The package is installed in the consuming project and Node.js is 20 or newer. |
| `not_installed` | The provider CLI is installed for the current OS user, or its path is passed in settings (`agyPath`, `opencodePath`, `codexPath`). Core never installs CLIs. |
| `incompatible_version` | The CLI is older than the minimum version. Update it with the provider's official installer. |
| Installed but `compatibility: 'untested'` | Sign-in still works. Secured profiles re-verify the version and refuse untested ones. |
| `auth_required` | Start sign-in with `beginLogin()`; do not ask users to run CLI commands. |
| `auth_expired` | Show "reconnect" and start sign-in again. |
| `quota_exhausted` | The account is still signed in. Wait for `availability.resetAt` or let the user choose another provider. |
| `login_in_progress` | A sign-in for this provider is already running; cancel it or wait. |
| `unexpected_prompt` | The CLI printed a question Core does not know (often after a CLI update). Nothing was answered. Update Core or report the CLI version. |
| `unsafe_url` | The CLI printed a sign-in address outside the provider's allowlist; it was not opened. |
| `confirmation_required` | Global logout or account switch affects other applications; pass `confirmGlobal: true` only after the user confirmed. |
| `security_blocked` | The provider has no verified profile for this use. Do not loosen permissions to work around it. |
| Model not in the current catalog | Use model ids from `session.configOptions`, not from the CLI's own model listing. |
| MCP `unsupported` | The runtime does not advertise HTTP MCP, or stdio MCP was not enabled with `mcpTransports`. |
| Orphan processes | Call `session.close()` and `agent.shutdown()`; check `ownedProcesses()` on the auth manager. |
| A terminal window appears during sign-in | Not expected: Core spawns with `windowsHide: true` and no shell. Report the provider and CLI version. |
| A host application does not see a new Core version | Reinstall the pinned dependency after changing the pin. |
