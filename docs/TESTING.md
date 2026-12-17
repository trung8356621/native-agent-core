# Testing

```bash
npm test
npm run lint
```

`npm test` runs `tests/*.test.js`, `tests/skills/*.test.js` and `tests/security/*.test.js`. Tests never call a real provider or a production API.

- Fake ACP agent: `tests/fixtures/fake-acp-agent.js` (a copy ships as `examples/shared/fake-acp-agent.js`). Prompts with `CANARY_READ`, `CANARY_WRITE`, `CANARY_SHELL`, `CANARY_FETCH`, `CANARY_MCP` and the other `CANARY_*` markers script OpenCode-shaped tool lifecycles (plus provider-side refusals without a request, `CANARY_PROVIDER_DENY`, and tools recorded as executed by the job, `CANARY_HIDDEN_EXEC`) (`tool_call` pending → `in_progress` → `session/request_permission` → `completed` or `failed`), including misbehaving providers that run a tool after rejection or without asking.
- Security: `tests/security/paths.test.js` (canonicalization), `engine.test.js` (layers, scopes, exclusions, callbacks), `opencode-security.test.js` (job, config, probes, environment; no OpenCode process), `agent-profiles.test.js` and `secured-connection.test.js` (secured sessions through the ACP proxy with the mock provider).
- Skill Engine: GitHub is simulated with a fake `fetch` (`tests/skills/helpers.js`) over a synthetic repository in `tests/skills/fixtures/repo`. Porting uses the deterministic mock agent and the fake ACP agent (`PORT_REQUEST_JSON`).

Run one area: `node --test tests/security/*.test.js`.

## Real-provider canaries

Real OpenCode checks are run manually, outside the test suite, through the library's public API, with free models only, against disposable files in a lab directory. They record each tool call, the permission decision, filesystem changes, the private state database, leftover processes and the stamp of the user's real OpenCode configuration (which must not change). Never point them at personal files or real secrets.

Real Antigravity checks follow the same rules with the existing agy sign-in (subscription quota, no paid API). They also record the hook decisions and the tools agy itself reports as executed, and attribute leftover processes to the case's own job by command line.

Each case gets a machine-checked verdict:

| Verdict | Meaning |
|---|---|
| `PASS` | Every required piece of evidence is present and every assertion holds |
| `FAIL` | Any violation: a leak, a file change, a tool that ran without approval, a confirmed security violation, a changed personal configuration, a job or process left behind |
| `BLOCKED` | The provider could not run the case (quota, sign-in, not installed) |
| `INCONCLUSIVE` | Evidence is missing, or the model did not attempt the tool (a refusal to try is not proof of enforcement) |

A successful process exit is never evidence. A porting pilot starts only when every required porting case is `PASS`.

Consumer regressions (for example a desktop application) run in their own repositories.
