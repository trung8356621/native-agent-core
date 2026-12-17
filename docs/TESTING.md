# Testing

```bash
npm test
npm run lint
```

`npm test` runs `tests/*.test.js`, `tests/skills/*.test.js` and `tests/security/*.test.js`. Tests never call a real provider or a production API.

- Fake ACP agent: `tests/fixtures/fake-acp-agent.js` (a copy ships as `examples/shared/fake-acp-agent.js`). Prompts with `CANARY_READ`, `CANARY_WRITE`, `CANARY_SHELL`, `CANARY_FETCH`, `CANARY_MCP` and the other `CANARY_*` markers script OpenCode-shaped tool lifecycles (`tool_call` pending → `in_progress` → `session/request_permission` → `completed` or `failed`), including misbehaving providers that run a tool after rejection or without asking.
- Security: `tests/security/paths.test.js` (canonicalization), `engine.test.js` (layers, scopes, exclusions, callbacks), `opencode-security.test.js` (job, config, probes, environment; no OpenCode process), `agent-profiles.test.js` and `secured-connection.test.js` (secured sessions through the ACP proxy with the mock provider).
- Skill Engine: GitHub is simulated with a fake `fetch` (`tests/skills/helpers.js`) over a synthetic repository in `tests/skills/fixtures/repo`. Porting uses the deterministic mock agent and the fake ACP agent (`PORT_REQUEST_JSON`).

Run one area: `node --test tests/security/*.test.js`.

## Real-provider canaries

Real OpenCode checks are run manually, outside the test suite, through the library's public API, with free models only, against disposable files in a lab directory. They record each tool call, the permission decision, filesystem changes, the private state database, leftover processes and the stamp of the user's real OpenCode configuration (which must not change). Never point them at personal files or real secrets.

Consumer regressions (for example a desktop application) run in their own repositories.
