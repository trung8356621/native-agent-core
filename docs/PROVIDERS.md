# Providers

| Provider | Runtime | `standard` | `skill-porting` / `restricted` |
|---|---|---|---|
| `opencode` | `opencode acp` | Shared runtime, user's OpenCode setup; free models by default, no paid fallback | Verified for OpenCode 2.5.1: private job, mandatory ask gate, no login (free models only) |
| `openai-codex` | `@agentclientprotocol/codex-acp` | ChatGPT login only; API keys removed from the environment | Unavailable (no verified permission gate) |
| `google-antigravity` | `agy acp` | Own environment, not the personal `~/.gemini`; security gate kept | Unavailable |
| `anthropic-claude-code` | not started | `policy_blocked`; PATH discovery only | Unavailable |
| `mock-acp` | fake ACP agent | Only when the consumer passes `mockAgentPath` | Test double (always verifies) |

No provider calls an LLM API directly; that belongs to the host application's provider infrastructure. See [MIGRATION_RESPONSES_PROVIDER.md](MIGRATION_RESPONSES_PROVIDER.md).

Model lists are not hard-coded. They come from the provider's `configOptions` when a session is created.

## Provider security descriptors

A provider supports secured profiles when it carries a `security` descriptor (`enforcement`, `profiles`, `testedVersions`, `mapper`, `isKnownTool`, `restriction`, `prepareJob`, `limitations`). `opencodeProviderSecurity({ resolveBinary })` returns the OpenCode descriptor for applications with their own provider registry. A custom provider without a descriptor stays unavailable for `skill-porting` and `restricted`. See [SECURITY_MODEL.md](SECURITY_MODEL.md).
