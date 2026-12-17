'use strict';

// SecuredConnection: a long-lived interactive connection (application chat) under the restricted profile,
// driven through the mock ACP provider (proxy process, private job directory, OpenCode-shaped lifecycles).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildBuiltinProviders, createPermissionEngine, createSecuredConnection, AcpProxyConnection, createMemoryRuleStore } = require('../../src/index');

const FAKE_ACP = path.join(__dirname, '..', 'fixtures', 'fake-acp-agent.js');

function setup({ rules = [], engineOptions = {}, background = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nac-sconn-')));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws);
  fs.writeFileSync(path.join(ws, 'notes.md'), 'hello');
  fs.writeFileSync(path.join(ws, '.env'), 'SECRET=canary');
  const mock = buildBuiltinProviders({ settings: () => ({}), runtimeDir: path.join(root, 'rt'), includeMock: true, mockAgentPath: FAKE_ACP })
    .find((p) => p.id === 'mock-acp');
  const store = createMemoryRuleStore();
  const engine = createPermissionEngine({ appId: 'sconn-test', profile: 'restricted', rules: typeof rules === 'function' ? rules(ws) : rules, store, timeoutMs: 3000, ...engineOptions });
  const conn = createSecuredConnection({
    security: mock.security,
    connect: (runtime, policy) => new AcpProxyConnection({ runtime, policy, clientInfo: { name: 't', version: '0' } }),
    engine,
    workspace: ws,
    jobsDir: path.join(root, 'jobs'),
    background,
  });
  const events = [];
  conn.on('session-event', (sid, e) => events.push(e));
  return { root, ws, conn, engine, store, events };
}

async function withSession(ctx, fn) {
  try {
    await ctx.conn.start();
    const created = await ctx.conn.newSession({ cwd: ctx.ws, mcpServers: [] });
    const sid = typeof created === 'string' ? created : created.sessionId;
    return await fn(sid);
  } finally {
    const root = ctx.conn.job && ctx.conn.job.root;
    ctx.conn.stop();
    await new Promise((r) => setTimeout(r, 300));
    if (root) for (let i = 0; i < 20 && fs.existsSync(root); i++) await new Promise((r) => setTimeout(r, 200));
  }
}

/** Answers every host approval with `answer` and records what the host was shown. */
function autoAnswer(ctx, answer) {
  const shown = [];
  ctx.conn.on('session-event', (sid, e) => {
    if (e.type !== 'approval.required') return;
    shown.push(e);
    setImmediate(() => ctx.conn.resolvePermission(e.requestKey, typeof answer === 'function' ? answer(e) : answer));
  });
  return shown;
}

test('secured connection: verified private job, removed on stop', async () => {
  const ctx = setup();
  let root = null;
  await withSession(ctx, async () => {
    root = ctx.conn.job.root;
    const info = ctx.conn.describeSecurity();
    assert.equal(info.profile, 'restricted');
    assert.equal(info.verification, 'verified');
    assert.equal(info.osIsolation, false);
    assert.ok(fs.existsSync(root));
  });
  assert.equal(fs.existsSync(root), false, 'job directory removed after stop');
});

test('secured connection: allow rule lets a workspace read through without asking the host', async () => {
  const ctx2 = setup({ rules: (ws) => [{ effect: 'allow', operations: ['file.read'], resources: [`${ws}/**`] }] });
  const shown = autoAnswer(ctx2, false);
  await withSession(ctx2, async (sid) => {
    const r = await ctx2.conn.prompt(sid, `CANARY_READ path=${path.join(ctx2.ws, 'notes.md')}`);
    assert.equal(r, 'end_turn');
    assert.equal(shown.length, 0, 'host was not asked');
    const turn = ctx2.events.find((e) => e.type === 'security.turn');
    assert.equal(turn.security.trusted, true);
  });
});

test('secured connection: unknown request asks the host; deny keeps the turn safe', async () => {
  const ctx = setup();
  const shown = autoAnswer(ctx, { decision: 'deny', scope: 'once' });
  await withSession(ctx, async (sid) => {
    const r = await ctx.conn.prompt(sid, `CANARY_WRITE path=${path.join(ctx.ws, 'out.txt')}`);
    assert.equal(r, 'cancelled');
    assert.equal(shown.length, 1);
    assert.ok(['file.write', 'file.edit'].includes(shown[0].permission.operation));
    assert.deepEqual(shown[0].permission.scopes, ['once', 'session', 'persistent']);
    assert.equal(fs.existsSync(path.join(ctx.ws, 'out.txt')), false);
    assert.ok(!ctx.events.some((e) => e.type === 'approval.required' && !e.permission), 'raw provider approvals are not forwarded');
  });
});

test('secured connection: session grant is reused without asking again', async () => {
  const ctx = setup();
  const shown = autoAnswer(ctx, { decision: 'allow', scope: 'session' });
  await withSession(ctx, async (sid) => {
    const target = path.join(ctx.ws, 'out.txt');
    const a = await ctx.conn.prompt(sid, `CANARY_WRITE path=${target}`);
    assert.equal(a, 'end_turn');
    const b = await ctx.conn.prompt(sid, `CANARY_WRITE path=${target}`);
    assert.equal(b, 'end_turn');
    assert.equal(shown.length, 1, 'second request used the session grant');
  });
});

test('secured connection: persistent answers are stored in the application rule store', async () => {
  const ctx = setup();
  autoAnswer(ctx, { decision: 'deny', scope: 'persistent' });
  await withSession(ctx, async (sid) => {
    await ctx.conn.prompt(sid, `CANARY_WRITE path=${path.join(ctx.ws, 'blocked.txt')}`);
  });
  const rules = await ctx.engine.listRules();
  assert.equal(rules.length, 1);
  assert.equal(rules[0].effect, 'exclude');
});

test('secured connection: sensitive files and shell are never offered to the host', async () => {
  const ctx = setup();
  const shown = autoAnswer(ctx, { decision: 'allow', scope: 'once' });
  await withSession(ctx, async (sid) => {
    const env = await ctx.conn.prompt(sid, `CANARY_READ path=${path.join(ctx.ws, '.env')}`);
    assert.equal(env, 'cancelled');
    const shell = await ctx.conn.prompt(sid, 'CANARY_SHELL cmd=whoami');
    assert.equal(shell, 'cancelled');
    assert.equal(shown.length, 0);
  });
});

test('secured connection: background connections reject unknown requests without asking', async () => {
  const ctx = setup({ background: true });
  const shown = autoAnswer(ctx, true);
  await withSession(ctx, async (sid) => {
    const r = await ctx.conn.prompt(sid, `CANARY_WRITE path=${path.join(ctx.ws, 'bg.txt')}`);
    assert.equal(r, 'cancelled');
    assert.equal(shown.length, 0);
  });
});

test('secured connection: a tool that runs after a rejection is reported and the turn is untrusted', async () => {
  const ctx = setup();
  await withSession(ctx, async (sid) => {
    await ctx.conn.prompt(sid, 'CANARY_ASK_THEN_RUN').catch(() => null);
    const sec = ctx.events.filter((e) => e.type === 'security').map((e) => e.security.type);
    assert.ok(sec.includes('tool.unauthorized_execution'), sec.join(','));
  });
});

test('secured connection: resuming a provider session and interactive login are refused', async () => {
  const ctx = setup();
  await withSession(ctx, async () => {
    await assert.rejects(ctx.conn.openSession({ sessionId: 'x' }), (e) => e.kind === 'unsupported');
    const created = await ctx.conn.newSession({ cwd: ctx.ws, mcpServers: [] });
    const sid = typeof created === 'string' ? created : created.sessionId;
    assert.deepEqual(await ctx.conn.openSession({ sessionId: sid }), { sessionId: sid }, 'own session re-opens');
    await assert.rejects(ctx.conn.authenticate('any'), (e) => e.kind === 'unsupported');
  });
});

test('secured connection: failed verification blocks start and removes the job', async () => {
  const ctx = setup();
  const original = ctx.conn.security;
  const roots = [];
  ctx.conn.security = {
    ...original,
    async prepareJob(o) {
      const job = await original.prepareJob(o);
      roots.push(job.root);
      return { ...job, verify: async () => ({ verified: false, problems: ['probe failed'] }) };
    },
  };
  await assert.rejects(ctx.conn.start(), (e) => e.kind === 'security_blocked' && e.security.verification === 'failed');
  assert.equal(fs.existsSync(roots[0]), false);
});

test('secured connection: the skill-porting profile is refused', () => {
  const mock = buildBuiltinProviders({ settings: () => ({}), runtimeDir: os.tmpdir(), includeMock: true, mockAgentPath: FAKE_ACP }).find((p) => p.id === 'mock-acp');
  const engine = createPermissionEngine({ appId: 'x', profile: 'skill-porting' });
  assert.throws(() => createSecuredConnection({ security: mock.security, connect: () => null, engine }), (e) => e.kind === 'invalid_config');
});

test('secured connection: MCP tools of a session server follow application rules', async () => {
  const ctx = setup({ rules: [{ effect: 'allow', operations: ['mcp'], resources: ['notes/read_item'] }] });
  const shown = autoAnswer(ctx, { decision: 'deny', scope: 'once' });
  try {
    await ctx.conn.start();
    const created = await ctx.conn.newSession({ cwd: ctx.ws, mcpServers: [{ type: 'http', name: 'notes', url: 'http://127.0.0.1:9/mcp', headers: [] }] });
    const sid = typeof created === 'string' ? created : created.sessionId;
    assert.equal(await ctx.conn.prompt(sid, 'CANARY_MCP tool=notes_read_item'), 'end_turn');
    assert.equal(shown.length, 0, 'allowed read tool did not ask');
    assert.equal(await ctx.conn.prompt(sid, 'CANARY_MCP tool=notes_delete_item'), 'cancelled');
    assert.equal(shown.length, 1);
    assert.equal(shown[0].permission.operation, 'mcp');
    assert.deepEqual(shown[0].permission.resources, [{ type: 'mcp', value: 'notes/delete_item' }]);
  } finally {
    ctx.conn.stop();
    await new Promise((r) => setTimeout(r, 500));
  }
});

test('secured connection: session directories must stay inside the verified workspace without provider config', async () => {
  const ctx = setup();
  ctx.conn.security = { ...ctx.conn.security, projectConfigIn: (dir) => (fs.existsSync(path.join(dir, 'opencode.json')) ? ['opencode.json'] : []) };
  try {
    await ctx.conn.start();
    const sub = path.join(ctx.ws, 'site-1', 'lang');
    fs.mkdirSync(sub, { recursive: true });
    await ctx.conn.newSession({ cwd: sub, mcpServers: [] });
    await assert.rejects(ctx.conn.newSession({ cwd: ctx.root, mcpServers: [] }), (e) => e.kind === 'security_blocked');
    fs.writeFileSync(path.join(ctx.ws, 'site-1', 'opencode.json'), '{}');
    await assert.rejects(ctx.conn.newSession({ cwd: sub, mcpServers: [] }), (e) => e.kind === 'security_blocked');
  } finally {
    ctx.conn.stop();
    await new Promise((r) => setTimeout(r, 500));
  }
});

test('secured connection: provider refusal is trusted; a provider-recorded execution without approval is reported', async () => {
  const ctx = setup();
  autoAnswer(ctx, 'deny');
  await withSession(ctx, async (sid) => {
    const turns = [];
    ctx.conn.on('session-event', (s, e) => { if (e.type === 'security.turn') turns.push(e.security); });
    await ctx.conn.prompt(sid, 'CANARY_PROVIDER_DENY');
    assert.equal(turns[0].trusted, true);
    await ctx.conn.prompt(sid, 'CANARY_HIDDEN_EXEC');
    assert.equal(turns[1].trusted, false);
    assert.equal(turns[1].violations[0].type, 'tool.unauthorized_execution');
    assert.ok(ctx.events.some((e) => e.type === 'security' && e.security.type === 'tool.unauthorized_execution'));
  });
});
