# Legacy permission policy (`standard` profile)

The `standard` profile keeps the 0.1.x behavior: the provider runs with its own configuration and asks only for what its own rules mark "ask". Those requests are decided by a default-deny policy.

The consumer provides:

- `allowedTools`
- `serverNames`
- `autoAllowTools`
- `permissionTimeoutMs`
- or a permission plugin for the ACP proxy

Shell and the ACP kinds `execute`, `edit`, `delete`, `move` and `fetch` are rejected unless the policy allowlists the tool. Rejections use `reject_once`; the library never selects `reject_always` or `allow_always`.

Tools the provider runs without asking are not seen by this policy. For host control over every tool request use the `restricted` profile and the permission engine: see [PERMISSIONS.md](PERMISSIONS.md).
