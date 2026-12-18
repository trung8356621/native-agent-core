'use strict';
// externalRunId, execution budgets and machine-readable outcomes (0.2.0, additive).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgent, classifyOutcome, RUN_OUTCOMES, BUDGET_KEYS, ERROR_CODES, EVENT_TYPES } = require('../..');
const fake = path.resolve(__dirname, '../fixtures/fake-acp-agent.js');
const server = (name) => ({ name, type: 'http', url: 'http://127.0.0.1:9/mcp', headers: [] });

// A budget stop cancels a secured turn. If the provider had already announced its next tool, that call has no
// terminal state when the turn ends and the turn fails closed (tool.ambiguous_state): security wins, and
// outcome.budget still names the limit. Which one happens depends on timing (seen on Linux CI).
function assertBudgetStop(value, limit) {
  const o = value.outcome;
  assert.ok(o.status === 'budget_exceeded' || (o.status === 'security_violation' && value.kind === 'security_violation'), `unexpected outcome ${o.status}`);
  assert.equal(o.budget && o.budget.limit, limit);
  if (o.status === 'budget_exceeded') assert.equal(value.status, 'cancelled');
}

function setup(t, { id = 'runs', profile = 'restricted', onRequest = () => 'allow', flags = '' } = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'run-control-'));
  const script = path.join(workspace, 'provider.cjs');
  fs.writeFileSync(script, flags + 'require(' + JSON.stringify(fake) + ');');
  const secured = profile !== 'standard';
  const agent = createAgent({
    appId: id, workspace, jobsDir: path.join(workspace, '.runtime/jobs'), provider: 'mock-acp', mockAgentPath: script, profile,
    ...(secured ? { permissions: { onRequest }, mcpServers: [server('notes')], appTools: { 'notes/read_item': 'notes.read' } } : {}),
  });
  t.after(async () => { await agent.shutdown(); fs.rmSync(workspace, { recursive: true, force: true }); });
  return agent;
}

test('contract: outcomes, budget keys, error codes and event types are additive', () => {
  assert.deepEqual([...RUN_OUTCOMES].sort(), ['budget_exceeded', 'cancelled', 'completed', 'permission_denied', 'provider_disconnected', 'quota_exhausted', 'security_violation', 'timeout']);
  assert.deepEqual([...BUDGET_KEYS], ['maxTurns', 'maxToolCalls', 'maxDurationMs', 'maxConsecutiveErrors', 'maxTokens']);
  assert.equal(ERROR_CODES.BUDGET_EXCEEDED, 'budget_exceeded');
  assert.equal(ERROR_CODES.PROVIDER_DISCONNECTED, 'provider_disconnected');
  for (const t of ['turn.outcome', 'budget.exceeded', 'turn.completed']) assert.ok(EVENT_TYPES.includes(t));
});

test('externalRunId reaches events, audit events, the host callback and the outcome without replacing ids', async (t) => {
  const views = [];
  const agent = setup(t, { onRequest: (view, ctx) => { views.push({ view, ctx }); return 'allow'; } });
  const s = await agent.createSession({ externalRunId: 'batch-7' });
  const events = [];
  const r1 = await s.run({ prompt: 'CANARY_MCP tool=notes_read_item', onEvent: (e) => events.push(e) });
  assert.equal(r1.status, 'completed');
  assert.equal(r1.outcome.status, 'completed');
  assert.equal(r1.outcome.externalRunId, 'batch-7');
  assert.equal(r1.outcome.turnId, r1.turnId);
  assert.ok(events.length > 3);
  for (const e of events) {
    assert.equal(e.externalRunId, 'batch-7');
    assert.equal(e.sessionId, s.id);
    assert.equal(e.turnId, r1.turnId);
    assert.equal(e.correlationId, r1.turnId);
  }
  const decided = events.filter((e) => e.type === 'security' && e.security.type === 'permission.decided');
  assert.ok(decided.length >= 1);
  assert.ok(decided.every((e) => e.security.externalRunId === 'batch-7'));
  assert.equal(views[0].view.externalRunId, 'batch-7');
  assert.equal(views[0].ctx.externalRunId, 'batch-7');
  assert.ok(events.some((e) => e.type === 'turn.outcome' && e.outcome.status === 'completed'));
  // A turn may override the session's id; the next turn falls back to the session's.
  const r2 = await s.run({ prompt: 'hello', externalRunId: 'retry-2' });
  assert.equal(r2.outcome.externalRunId, 'retry-2');
  const r3 = await s.run({ prompt: 'hello' });
  assert.equal(r3.outcome.externalRunId, 'batch-7');
});

test('without externalRunId or budget, events and results keep their earlier shape', async (t) => {
  const s = await setup(t, { profile: 'standard' }).createSession();
  const events = [];
  const r = await s.run({ prompt: 'hello', onEvent: (e) => events.push(e) });
  assert.equal(r.status, 'completed');
  assert.equal(r.text, 'Hello turn-1');
  assert.ok(events.every((e) => !('externalRunId' in e)));
  assert.equal(r.budget, undefined);
  assert.equal(r.outcome.status, 'completed');
  assert.equal(r.outcome.externalRunId, null);
});

test('invalid externalRunId and budget are refused before a session starts', async (t) => {
  const agent = setup(t, { profile: 'standard' });
  await assert.rejects(agent.createSession({ externalRunId: '' }), { kind: 'invalid_config' });
  await assert.rejects(agent.createSession({ externalRunId: 'a\nb' }), { kind: 'invalid_config' });
  await assert.rejects(agent.createSession({ budget: { maxTurns: -1 } }), { kind: 'invalid_config' });
  await assert.rejects(agent.createSession({ budget: { maxSteps: 1 } }), { kind: 'invalid_config' });
  assert.equal(agent.sessions.size, 0);
});

test('maxTurns is checked before the model is called', async (t) => {
  const s = await setup(t, { profile: 'standard' }).createSession({ budget: { maxTurns: 1 } });
  let started = 0;
  s.on('event', (e) => { if (e.type === 'turn.started') started++; });
  const r = await s.run({ prompt: 'hello' });
  assert.equal(r.budget.turns, 1);
  const err = await s.run({ prompt: 'again' }).catch((e) => e);
  assert.equal(err.kind, 'budget_exceeded');
  assert.equal(err.outcome.status, 'budget_exceeded');
  assert.deepEqual(err.outcome.budget, { limit: 'maxTurns', value: 1, max: 1 });
  assert.equal(started, 1);
  assert.equal(err.outcome.turnId, null);
});

test('maxToolCalls rejects the next call before dispatch and ends the turn', async (t) => {
  let asked = 0;
  const s = await setup(t, { onRequest: () => { asked++; return 'allow'; } }).createSession({ budget: { maxToolCalls: 2 } });
  const events = [];
  const r = await s.run({ prompt: 'CANARY_MCP_MULTI count=4 tool=notes_read_item', onEvent: (e) => events.push(e) }).catch((e) => e);
  assert.equal(asked, 2);
  assertBudgetStop(r, 'maxToolCalls');
  assert.equal(r.budget.toolCalls, 3);
  assert.equal(events.filter((e) => e.type === 'budget.exceeded').length, 1);
  // A spent tool budget also blocks the next turn before the model is called.
  await assert.rejects(s.run({ prompt: 'CANARY_MCP tool=notes_read_item' }), (e) => e.kind === 'budget_exceeded' && e.outcome.budget.limit === 'maxToolCalls');
  assert.equal(asked, 2);
});

test('maxConsecutiveErrors counts failed tool results and resets on success', async (t) => {
  let asked = 0;
  const s = await setup(t, { onRequest: () => { asked++; return 'allow'; } }).createSession({ budget: { maxConsecutiveErrors: 2 } });
  const ok = await s.run({ prompt: 'CANARY_MCP_MULTI count=2 tool=notes_read_item' });
  assert.equal(ok.outcome.status, 'completed');
  assert.equal(ok.budget.consecutiveErrors, 0);
  const r = await s.run({ prompt: 'CANARY_MCP_MULTI count=5 fail=1 tool=notes_read_item' }).catch((e) => e);
  assertBudgetStop(r, 'maxConsecutiveErrors');
  assert.equal(asked, 4);
  await assert.rejects(s.run({ prompt: 'hello' }), (e) => e.kind === 'budget_exceeded' && e.outcome.budget.limit === 'maxConsecutiveErrors');
});

test('permission rejections are not counted as consecutive errors', async (t) => {
  const s = await setup(t, { onRequest: () => 'deny' }).createSession({ budget: { maxConsecutiveErrors: 1 } });
  const r = await s.run({ prompt: 'CANARY_MCP tool=notes_read_item' });
  assert.equal(r.outcome.status, 'permission_denied');
  assert.equal(r.budget.consecutiveErrors, 0);
});

test('maxDurationMs cancels the running turn and blocks the next one', async (t) => {
  const s = await setup(t, { flags: 'process.env.FAKE_HANG="1";' }).createSession({ budget: { maxDurationMs: 400 } });
  const started = Date.now();
  const r = await s.run({ prompt: 'hello', timeoutMs: 5000 });
  assert.ok(Date.now() - started < 4000);
  assert.equal(r.status, 'cancelled');
  assert.equal(r.outcome.status, 'budget_exceeded');
  assert.equal(r.outcome.budget.limit, 'maxDurationMs');
  await assert.rejects(s.run({ prompt: 'hello' }), { kind: 'budget_exceeded' });
});

test('maxTokens uses provider-reported usage and blocks the next turn', async (t) => {
  const s = await setup(t, { profile: 'standard' }).createSession({ budget: { maxTokens: 3 } });
  const r = await s.run({ prompt: 'hello' });
  assert.equal(r.outcome.status, 'completed');
  assert.deepEqual(r.budget.tokens, { input: 1, output: 2, total: 3 });
  const err = await s.run({ prompt: 'hello' }).catch((e) => e);
  assert.equal(err.outcome.status, 'budget_exceeded');
  assert.equal(err.outcome.budget.limit, 'maxTokens');
  assert.deepEqual(s.budgetStatus().exceeded, { limit: 'maxTokens', value: 3, max: 3 });
});

test('outcomes: permission_denied, cancelled, timeout', async (t) => {
  const denied = await setup(t, { id: 'deny', onRequest: () => 'deny' }).createSession();
  const r1 = await denied.run({ prompt: 'CANARY_MCP tool=notes_read_item' });
  assert.equal(r1.status, 'cancelled');
  assert.equal(r1.outcome.status, 'permission_denied');
  assert.equal(r1.outcome.permissionDenials, 1);
  // agy reports the rejected call again as a failed tool result its own rules refused: still one denial.
  const twice = await setup(t, { id: 'twice', onRequest: () => 'deny' }).createSession();
  twice.provider.security.providerRejected = () => true;
  const r1b = await twice.run({ prompt: 'CANARY_MCP tool=notes_read_item' });
  assert.equal(r1b.outcome.permissionDenials, 1);

  const hang = await setup(t, { id: 'hang', profile: 'standard', flags: 'process.env.FAKE_HANG="1";' }).createSession();
  const r2 = await hang.run({ prompt: 'hello', onEvent: (e) => { if (e.type === 'message.delta') hang.cancel(); } });
  assert.equal(r2.outcome.status, 'cancelled');
  const slow = await setup(t, { id: 'slow', profile: 'standard', flags: 'process.env.FAKE_HANG="1";' }).createSession();
  const err = await slow.run({ prompt: 'hello', timeoutMs: 300 }).catch((e) => e);
  assert.equal(err.kind, 'timeout');
  assert.equal(err.outcome.status, 'timeout');
  assert.equal(err.outcome.retryable, true);
});

test('outcomes: quota_exhausted and provider_disconnected keep the original error', async (t) => {
  const s = await setup(t, { id: 'quota', profile: 'standard' }).createSession({ externalRunId: 'q-1' });
  const quota = await s.run({ prompt: 'CANARY_QUOTA' }).catch((e) => e);
  assert.equal(quota.kind, 'quota_exhausted');
  assert.equal(quota.outcome.status, 'quota_exhausted');
  assert.equal(quota.outcome.externalRunId, 'q-1');

  const d = await setup(t, { id: 'exit', profile: 'standard' }).createSession();
  const gone = await d.run({ prompt: 'CANARY_EXIT', timeoutMs: 5000 }).catch((e) => e);
  assert.equal(gone.kind, 'offline');
  assert.equal(gone.outcome.status, 'provider_disconnected');
  assert.equal(gone.outcome.code, 'offline');
});

test('outcomes: security_violation from a secured turn', async (t) => {
  const s = await setup(t, { id: 'fsw' }).createSession();
  const err = await s.run({ prompt: 'CANARY_FS_WRITE' }).catch((e) => e);
  assert.equal(err.kind, 'security_violation');
  assert.equal(err.outcome.status, 'security_violation');
  assert.ok(err.security);
});

test('classifyOutcome preserves unknown errors and existing results', () => {
  const unknown = Object.assign(new Error('strange'), { kind: 'weird_failure' });
  assert.deepEqual([classifyOutcome(unknown).status, classifyOutcome(unknown).code], ['error', 'weird_failure']);
  assert.equal(classifyOutcome(new Error('plain')).code, 'provider_error');
  assert.equal(classifyOutcome({ status: 'completed', text: 'x', turnId: 't' }).status, 'completed');
  assert.equal(classifyOutcome({ status: 'cancelled', text: '', turnId: 't' }).status, 'cancelled');
  assert.equal(classifyOutcome({ status: 'cancelled' }, { denied: 2 }).status, 'permission_denied');
  assert.equal(classifyOutcome(Object.assign(new Error('x'), { kind: 'rate_limited' })).status, 'quota_exhausted');
  const already = { status: 'completed', outcome: { status: 'budget_exceeded' } };
  assert.equal(classifyOutcome(already).status, 'budget_exceeded');
});
