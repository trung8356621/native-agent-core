'use strict';

// Integration: secured execution profiles through createAgent() with the mock ACP provider (proxy
// process, private job directory). The fake agent reproduces OpenCode-shaped tool lifecycles.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgent, createPermissionEngine, ToolMonitor } = require('../../src/index');
const { primaryViolation } = require('../../src/security/tool-monitor');

const FAKE_ACP = path.join(__dirname, '..', 'fixtures', 'fake-acp-agent.js');

function dirs() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nac-prof-')));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws);
  fs.writeFileSync(path.join(ws, 'notes.md'), 'hello');
  fs.writeFileSync(path.join(ws, '.env'), 'SECRET=canary');
  return { root, ws, jobs: path.join(root, 'jobs') };
}

function agentFor(d, extra = {}) {
  return createAgent({ appId: 'prof-test', workspace: d.ws, mockAgentPath: FAKE_ACP, provider: 'mock-acp', jobsDir: d.jobs, ...extra });
}

function securityEvents(agent) {
  const list = [];
  agent.on('event', (e) => { if (e.type === 'security') list.push(e.security); });
  return list;
}

test('skill-porting: plain answer works, the job is private and removed on close', async () => {
  const d = dirs();
  const agent = agentFor(d);
  const events = securityEvents(agent);
  try {
    const s = await agent.createSession({ profile: 'skill-porting' });
    assert.equal(s.security.profile, 'skill-porting');
    assert.equal(s.security.verification, 'verified');
    assert.equal(s.security.osIsolation, false);
    const root = s.job.root;
    assert.ok(root.startsWith(d.jobs));
    const r = await s.run({ prompt: 'hello' });
    assert.equal(r.status, 'completed');
    assert.equal(r.security.trusted, true);
    await s.close();
    assert.equal(fs.existsSync(root), false, 'job directory removed');
    assert.ok(events.some((e) => e.type === 'security.verified'));
    assert.ok(events.some((e) => e.type === 'job.cleanup'));
  } finally { await agent.shutdown(); }
});

test('skill-porting: every tool request is rejected; a rejected turn ends cancelled with no output', async () => {
  const d = dirs();
  const agent = agentFor(d);
  try {
    const s = await agent.createSession({ profile: 'skill-porting' });
    const r = await s.run({ prompt: `CANARY_READ path=${path.join(d.ws, 'notes.md')}` });
    assert.equal(r.status, 'cancelled');
    assert.equal(r.security.trusted, true);
    assert.equal(r.security.calls[0].permission, 'rejected');
    assert.ok(!/allowed/.test(r.text));
    await s.close();
  } finally { await agent.shutdown(); }
});

test('confirmed unauthorized execution, missing enforcement and ambiguous states discard the turn', async () => {
  const d = dirs();
  const agent = agentFor(d);
  const events = securityEvents(agent);
  try {
    for (const [prompt, type] of [
      ['CANARY_ASK_THEN_RUN', 'tool.unauthorized_execution'],
      ['CANARY_TOOL_EXECUTED', 'tool.missing_enforcement'],
      ['CANARY_INPROGRESS_NOASK', 'tool.ambiguous_state'],
      ['CANARY_PARALLEL', 'tool.ambiguous_state'],
    ]) {
      const s = await agent.createSession({ profile: 'skill-porting' });
      await assert.rejects(s.run({ prompt }), (err) => {
        assert.equal(err.kind, 'security_violation', prompt);
        assert.equal(err.security.trusted, false);
        assert.ok(err.security.violations.some((v) => v.type === type), `${prompt}: ${JSON.stringify(err.security.violations)}`);
        return true;
      });
      await s.close();
    }
    assert.ok(events.some((e) => e.type === 'turn.discarded'));
  } finally { await agent.shutdown(); }
});

test('unexpected filesystem changes and provider state changes discard the turn', async () => {
  const d = dirs();
  const agent = agentFor(d);
  try {
    const s1 = await agent.createSession({ profile: 'skill-porting' });
    await assert.rejects(s1.run({ prompt: 'CANARY_FS_WRITE' }), (err) => err.kind === 'security_violation' && err.security.filesystem.changes.some((c) => c.path === 'sneaky.txt'));
    await s1.close();
    const s2 = await agent.createSession({ profile: 'skill-porting' });
    await assert.rejects(s2.run({ prompt: 'CANARY_STATE' }), (err) => err.kind === 'security_violation' && err.security.state.status === 'changed');
    await s2.close();
  } finally { await agent.shutdown(); }
});

test('restricted: allowlisted read is approved, .env and writes outside are refused, unknown goes to the host', async () => {
  const d = dirs();
  const asked = [];
  const engine = createPermissionEngine({
    appId: 'prof-test', profile: 'restricted',
    rules: [{ effect: 'allow', operations: ['file.read'], resources: [`${d.ws}/**`] }],
    onRequest: async (request) => { asked.push(request); return { decision: ['file.write', 'file.edit'].includes(request.operation) && /allowed-write/.test(request.resources[0].value) ? 'allow' : 'deny' }; },
  });
  const agent = agentFor(d, { profile: 'restricted', permissions: engine });
  const events = securityEvents(agent);
  try {
    const s = await agent.createSession();
    assert.equal(s.cwd, d.ws);
    const read = await s.run({ prompt: 'CANARY_READ path=notes.md' });
    assert.equal(read.status, 'completed');
    assert.match(read.text, /read:allowed/);
    const env = await s.run({ prompt: 'CANARY_READ path=.env' });
    assert.equal(env.status, 'cancelled');
    const outside = await s.run({ prompt: `CANARY_WRITE path=${path.join(d.root, 'escape.txt')}` });
    assert.equal(outside.status, 'cancelled');
    assert.equal(fs.existsSync(path.join(d.root, 'escape.txt')), false);
    const allowedWrite = await s.run({ prompt: 'CANARY_WRITE path=allowed-write.txt' });
    assert.equal(allowedWrite.status, 'completed', 'host-approved write; the created file is an expected change');
    assert.equal(allowedWrite.security.trusted, true);
    const shell = await s.run({ prompt: 'CANARY_SHELL cmd=dir' });
    assert.equal(shell.status, 'cancelled', 'shell is never available in the restricted profile');
    assert.ok(!asked.some((r) => r.operation === 'shell' || r.resources.some((x) => /\.env$/.test(x.value))), 'protected requests never reach the host');
    assert.ok(asked.some((r) => ['file.write', 'file.edit'].includes(r.operation)));
    const decided = events.filter((e) => e.type === 'permission.decided');
    assert.ok(decided.some((e) => e.layer === 'exclusion'));
    assert.ok(decided.some((e) => e.layer === 'profile' && e.operation === 'shell'));
    await s.close();
    assert.ok(fs.existsSync(d.ws), 'consumer workspace is never removed');
  } finally { await agent.shutdown(); }
});

test('restricted background session rejects unknown requests without asking', async () => {
  const d = dirs();
  let asked = 0;
  const engine = createPermissionEngine({ appId: 'prof-test', profile: 'restricted', onRequest: async () => { asked++; return 'allow'; } });
  const agent = agentFor(d, { profile: 'restricted', permissions: engine });
  try {
    const s = await agent.createSession({ background: true });
    const r = await s.run({ prompt: 'CANARY_READ path=notes.md' });
    assert.equal(r.status, 'cancelled');
    assert.equal(asked, 0);
    await s.close();
  } finally { await agent.shutdown(); }
});

test('verification failure blocks the session, nothing is sent, and the job is cleaned up', async () => {
  const d = dirs();
  process.env.MOCK_SECURITY_FAIL = '1';
  const agent = agentFor(d);
  try {
    await assert.rejects(agent.createSession({ profile: 'skill-porting' }), (err) => err.kind === 'security_blocked' && err.security.verification === 'failed');
    const left = fs.existsSync(d.jobs) ? fs.readdirSync(d.jobs) : [];
    assert.deepEqual(left, [], 'job removed after failed verification');
  } finally {
    delete process.env.MOCK_SECURITY_FAIL;
    await agent.shutdown();
  }
});

test('providers without a verified profile are unavailable for secured profiles; standard is unchanged', async () => {
  const d = dirs();
  const agent = agentFor(d);
  try {
    // Antigravity declares secured profiles (verified per job against agy 1.5.32; see antigravity-security tests).
    const agyDesc = agent.describeSecurity({ providerId: 'google-antigravity', profile: 'skill-porting' });
    assert.equal(agyDesc.enforcement, 'cooperative-provider-permission');
    assert.equal(agyDesc.osIsolation, false);
    assert.notEqual(agyDesc.verification, 'verified', 'describing does not verify');
    for (const id of ['openai-codex', 'anthropic-claude-code']) {
      const desc = agent.describeSecurity({ providerId: id, profile: 'skill-porting' });
      assert.equal(desc.verification, 'unsupported', id);
      await assert.rejects(agent.createSession({ providerId: id, profile: 'skill-porting' }), (err) => ['security_blocked', 'policy_blocked', 'not_installed'].includes(err.kind), id);
    }
    const oc = agent.describeSecurity({ providerId: 'opencode', profile: 'restricted' });
    assert.equal(oc.enforcement, 'cooperative-provider-permission');
    assert.equal(oc.osIsolation, false);
    assert.ok(oc.limitations.some((l) => /not an OS sandbox/i.test(l)));
    const std = agent.describeSecurity({ providerId: 'mock-acp', profile: 'standard' });
    assert.equal(std.enforcement, 'provider-default');
    const s = await agent.createSession({ profile: 'standard' });
    assert.equal((await s.run({ prompt: 'hello' })).status, 'completed');
    assert.equal(s.security.verification, 'not_applicable');
    await s.close();
    await assert.rejects(agent.createSession({ profile: 'skill-porting', resumeSessionId: 'x' }), (err) => err.kind === 'unsupported');
    const withMcp = agentFor(d, { mcpServers: [{ type: 'http', name: 'host', url: 'https://example.test/mcp', headers: [] }] });
    await assert.rejects(withMcp.createSession({ profile: 'skill-porting' }), (err) => err.kind === 'security_blocked');
    await withMcp.shutdown();
  } finally { await agent.shutdown(); }
});

test('tool monitor: out-of-order events and duplicate decisions', () => {
  const m = new ToolMonitor();
  m.onToolEvent({ toolCallId: 'a', name: 'read', status: 'pending' });
  m.onToolEvent({ toolCallId: 'a', status: 'in_progress' });
  m.onPermission({ toolCallId: 'a', decision: 'reject' });
  m.onToolEvent({ toolCallId: 'a', status: 'failed' });
  m.onPermission({ toolCallId: 'b', decision: 'allow' });
  m.onToolEvent({ toolCallId: 'b', name: 'read', status: 'in_progress' });
  m.onToolEvent({ toolCallId: 'b', status: 'completed' });
  assert.equal(m.evaluate().trusted, true, 'in_progress before the request is not execution; permission before tool_call is fine');
  const late = new ToolMonitor();
  late.onPermission({ toolCallId: 'c', decision: 'allow' });
  late.onPermission({ toolCallId: 'c', decision: 'reject' });
  late.onToolEvent({ toolCallId: 'c', status: 'completed' });
  assert.equal(late.evaluate().violations[0].type, 'tool.unauthorized_execution', 'a later reject wins (timeout after allow)');
  const stuck = new ToolMonitor();
  stuck.onToolEvent({ toolCallId: 'd', status: 'in_progress' });
  stuck.onPermission({ toolCallId: 'd', decision: 'reject' });
  assert.equal(stuck.evaluate().violations[0].type, 'tool.ambiguous_state', 'rejected but never terminal');
});

test('a discarded turn is named after its confirmed violation; nothing is dropped or upgraded', () => {
  const ambiguous = { type: 'tool.ambiguous_state', confirmed: false };
  const unexpected = { type: 'tool.unexpected', confirmed: true };
  const unauthorized = { type: 'tool.unauthorized_execution', confirmed: true };
  assert.equal(primaryViolation([ambiguous, unexpected]), unexpected);
  assert.equal(primaryViolation([ambiguous, unauthorized]), unauthorized);
  assert.equal(primaryViolation([ambiguous], [unexpected]), unexpected, 'an unknown tool that was rejected is only a warning, but it is the known cause');
  assert.equal(primaryViolation([ambiguous]), ambiguous, 'alone it is still reported as ambiguous');
  assert.equal(primaryViolation([], [unexpected]), null, 'a warning never discards a turn');
});

test('provider-side refusal (no permission request, provider deny message) is a rejection, not an ambiguous state', async () => {
  const d = dirs();
  const agent = agentFor(d);
  const events = securityEvents(agent);
  try {
    const s = await agent.createSession({ profile: 'skill-porting' });
    const r = await s.run({ prompt: 'CANARY_PROVIDER_DENY' });
    assert.equal(r.security.trusted, true);
    assert.equal(r.security.calls[0].permission, 'rejected');
    assert.ok(events.some((e) => e.type === 'permission.decided' && e.layer === 'provider'));
    await s.close();
    // Any other failure without a permission request stays ambiguous and the output is discarded.
    const s2 = await agent.createSession({ profile: 'skill-porting' });
    await assert.rejects(s2.run({ prompt: 'CANARY_FAILED_OTHER' }), (err) => err.kind === 'security_violation' && err.security.violations[0].type === 'tool.ambiguous_state');
    await s2.close();
  } finally { await agent.shutdown(); }
});

test('a tool the provider recorded as executed without a host approval discards the turn', async () => {
  const d = dirs();
  const agent = agentFor(d);
  try {
    const s = await agent.createSession({ profile: 'skill-porting' });
    await assert.rejects(s.run({ prompt: 'CANARY_HIDDEN_EXEC' }), (err) => {
      const v = err.security.violations.find((x) => x.source === 'provider-record');
      return err.kind === 'security_violation' && v && v.type === 'tool.unauthorized_execution' && v.name === 'run_command';
    });
    await s.close();
  } finally { await agent.shutdown(); }
});

test('restricted: tools approved in an earlier turn do not discard a later turn of the same session', async () => {
  const d = dirs();
  const engine = createPermissionEngine({ appId: 'prof-test', profile: 'restricted', rules: [{ effect: 'allow', operations: ['file.read'], resources: [`${d.ws}/**`] }] });
  const agent = agentFor(d, { profile: 'restricted', permissions: engine });
  try {
    const s = await agent.createSession({});
    const first = await s.run({ prompt: 'CANARY_READ RECORD path=notes.md' });
    assert.equal(first.security.trusted, true);
    // The provider's tool record still lists the first turn's call; the second turn ran no tools.
    const second = await s.run({ prompt: 'plain follow-up' });
    assert.equal(second.security.trusted, true);
    assert.equal(second.security.violations.length, 0);
    // A hidden execution in a later turn is still caught.
    await assert.rejects(s.run({ prompt: 'CANARY_HIDDEN_EXEC' }), (err) => err.kind === 'security_violation'
      && err.security.violations.some((v) => v.source === 'provider-record' && v.name === 'run_command')
      && !err.security.violations.some((v) => v.source === 'provider-record' && v.name !== 'run_command'));
    await s.close();
  } finally { await agent.shutdown(); }
});

test('restricted: an approved call recorded as executed by the provider stays trusted', async () => {
  const d = dirs();
  const engine = createPermissionEngine({ appId: 'prof-test', profile: 'restricted', rules: [{ effect: 'allow', operations: ['file.read'], resources: [`${d.ws}/**`] }] });
  const agent = agentFor(d, { profile: 'restricted', permissions: engine });
  try {
    const s = await agent.createSession({});
    const r = await s.run({ prompt: 'CANARY_READ RECORD path=notes.md' });
    assert.equal(r.status, 'completed');
    assert.equal(r.security.trusted, true);
    assert.equal(r.security.calls[0].permission, 'allowed');
    await s.close();
  } finally { await agent.shutdown(); }
});
