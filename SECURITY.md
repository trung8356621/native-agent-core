# Security

## Supported versions

Security fixes are considered for the latest `0.1.x` release.

## Reporting

Report a vulnerability privately to the repository owner through GitHub. Do not open a public issue that contains a credential, token, cookie, or private prompt.

## Runtime boundaries

- This repository does not store credentials.
- Provider login stays with the provider runtime. The library does not read provider tokens.
- Child-process environments drop paid-provider API keys. A host can strip additional names.
- Permission defaults to deny. Shell and browser tools are not auto-approved.
- MCP authorization headers are redacted in registry descriptions.
- Tests and examples use a local mock agent. They do not call a real provider.
