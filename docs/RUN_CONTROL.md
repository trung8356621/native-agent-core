# Run correlation, budgets and outcomes

Added in 0.2.0. All of it is optional and additive: without `externalRunId` or `budget`, events and results
keep their earlier shape, plus an `outcome` field on `session.run()` results and errors.

```js
const session = await agent.createSession({
  profile: 'restricted',
  externalRunId: 'batch-42',                      // your id: job, batch, ticket
  budget: { maxTurns: 5, maxToolCalls: 40, maxDurationMs: 10 * 60_000, maxConsecutiveErrors: 3, maxTokens: 500_000 },
});
try {
  const r = await session.run({ prompt, onEvent, signal });   // run({ externalRunId }) overrides for one turn
  if (r.outcome.status !== 'completed') handle(r.outcome);
} catch (err) {
  handle(err.outcome);                             // errors from run() carry outcome (and budget when set)
}
session.budgetStatus();                            // { limits, turns, toolCalls, consecutiveErrors, tokens, elapsedMs, exceeded }
```

## externalRunId

- A non-empty string of at most 200 printable characters; anything else is `invalid_config`.
- Set per session (`createSession`) and optionally per turn (`run`). It is copied onto:
  - every event envelope of the session (`event.externalRunId`, only when set);
  - security and audit events (`event.security.externalRunId`), including the permission engine's
    `permission.requested` and `permission.decided` events;
  - the host permission callback: `onRequest(view, ctx)` sees `view.externalRunId` and `ctx.externalRunId`;
  - `outcome.externalRunId`.
- It never replaces `sessionId`, `turnId` or `correlationId`. Join records on `appId`, `sessionId`, `turnId`,
  `correlationId` and `externalRunId`.
- A run spanning several sessions uses the same id on each session; budgets stay per session.

## Budgets

Limits apply to all turns of one session. Each is a non-negative integer; unknown keys are `invalid_config`.

| Limit | Checked | When reached |
|---|---|---|
| `maxTurns` | before the model is called | the run is refused with `budget_exceeded`; the model is not called |
| `maxToolCalls` | when a tool call is announced or asks for permission | the call over the limit is refused, the turn is cancelled, later turns are refused |
| `maxDurationMs` | deadline from the first `run()` of the session | the running turn is cancelled, later turns are refused |
| `maxConsecutiveErrors` | failed tool results and failed turns in a row | the turn is cancelled, later turns are refused |
| `maxTokens` | provider-reported usage at the end of each turn | later turns are refused |

Each limit emits one `budget.exceeded` event `{ budget: { limit, value, max } }`. `outcome.budget` names the limit.

Enforcement limitations (also exported as `BUDGET_LIMITATIONS`):

- Core enforces where it sees the work. A tool the provider runs without asking for permission may already
  be running when the turn is cancelled. In secured profiles every tool asks, so the over-limit call is refused
  before dispatch.
- Cancellation is cooperative and does not undo committed side effects. Work already dispatched to an MCP
  server is stopped only by the host: pass the same `AbortSignal` to the turn and to your MCP handler
  (see `examples/consumer-run`). An out-of-process MCP server must receive and honour a per-run cancellation
  signal of its own.
- `maxTokens` relies on ACP `PromptResponse.usage`. A provider that reports no usage is not limited and
  `budgetStatus().tokens` stays `null`. A turn cannot be stopped mid-way by token use.
- Tools rejected by the permission layer are not counted as errors. A successful tool result resets
  `maxConsecutiveErrors`; a completed turn resets it unless its last tool result failed.
- `SecuredConnection` (long-lived chats) does not take budgets; enforce limits in the host.

## Outcomes

`outcome.status` is one of `RUN_OUTCOMES`, or `'error'` for an error Core cannot classify:

| Status | From |
|---|---|
| `completed` | the provider ended the turn normally |
| `cancelled` | host cancel (`session.cancel()`, `AbortSignal`, `close()`) or provider cancel |
| `permission_denied` | the turn ended cancelled after at least one rejected permission request and no host cancel; or a `permission_denied` error |
| `quota_exhausted` | `quota_exhausted` or `rate_limited` errors (`outcome.code` keeps which) |
| `budget_exceeded` | a budget limit |
| `provider_disconnected` | an `offline` error while the provider process exited (`outcome.code` stays `offline`) |
| `timeout` | `timeoutMs` passed |
| `security_violation` | the secured turn was discarded; `err.security` has the details |

`outcome` = `{ status, code, reason, retryable, externalRunId, turnId, permissionDenials, budget }`.

- Outcomes come from structured signals only (error codes, permission decisions, provider process state,
  budget counters), never from model text.
- Errors keep their `kind`/`code`, message and existing fields; `outcome` is added. Unknown errors become
  `{ status: 'error', code: <original code> }`.
- A turn can end `completed` even though a tool was rejected (Antigravity ends the turn after a rejection);
  check `outcome.permissionDenials` and `result.security.calls`.
- A security violation wins over a budget or cancel reason: the output must be discarded. A budget stop in a
  secured session can end this way when the provider had already announced its next tool (the call never reaches
  a final state, `tool.ambiguous_state`); `outcome.budget` still names the limit and later turns are refused.
- Each `run()` publishes one `turn.outcome` event `{ outcome, budget }`, also delivered to that run's `onEvent`.
- `classifyOutcome(value)` classifies any result or error the same way.
