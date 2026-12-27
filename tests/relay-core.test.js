'use strict';

// Durable, strictly resumable sessions. Every provider here is a local fake; no real runtime, sign-in or quota.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createAgent, AcpConnection, buildBuiltinProviders, createJsonFileSessionStore, createMemorySessionStore } = require('../src/index');
const { AcpProxyConnection } = require('../src/acp/acp-proxy');
const { describeApproval } = require('../src/session/approval');
const { ResponseCollector } = require('../src/session/response');
const { personalSkillRules, withSkillRules } = require('../src/providers/codex-skills');

const FAKE = path.join(__dirname, 'fixtures', 'fake-relay-agent.js');
const APP_SERVER = path.join(__dirname, 'fixtures', 'fake-codex-app-server.js');
const MODES = { configId: 'mode', modes: { 'read-only': 'read-only', 'workspace-write': 'workspace-write' }, defaultMode: 'read-only' };

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nac-relay-'));
  const agents = [];
  t.after(async () => {
    for (const a of agents) await a.shutdown();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const folder = (name) => { const d = path.join(dir, name); fs.mkdirSync(d, { recursive: true }); return d; };
  const env = { FAKE_STATE: path.join(dir, 'provider.json'), FAKE_LOG: path.join(dir, 'log') };
  const calls = (name) => { try { return fs.readFileSync(env.FAKE_LOG, 'utf8').split('\n').filter((l) => l === name).length; } catch { return 0; } };
  const connections = [];
  const make = ({ extraEnv = {}, proxy = false, provider = {}, ...options } = {}) => {
    const childEnv = { ...process.env, ...env, ...extraEnv };
    const a = createAgent({
      appId: 'relay', workspace: folder('default'), runtimeDir: folder('runtime'), includeBuiltinProviders: false, provider: 'fake',
      permissionPolicy: { mode: 'delegate' },
      providers: [{
        id: 'fake', kind: 'acp', label: 'fake', capabilities: {}, permissionModes: MODES,
        async detect() { return { available: true }; },
        async availability() { return { status: 'available' }; },
        connect(_d, policy) {
          const conn = proxy
            ? new AcpProxyConnection({ clientInfo: { name: 't', version: '0' }, policy, runtime: { command: process.execPath, args: [FAKE], env: childEnv, cwd: os.tmpdir() } })
            : new AcpConnection({ clientInfo: { name: 't', version: '0' }, policy, spawn: () => spawn(process.execPath, [FAKE], { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] }) });
          connections.push(conn);
          return conn;
        },
        ...provider,
      }],
      ...options,
    });
    agents.push(a);
    return a;
  };
  return { dir, folder, make, calls, connections, storeFile: path.join(dir, 'data', 'sessions.json') };
}

const code = (value) => (err) => { assert.equal(err.code, value, `${err.code}: ${err.message}`); return true; };
function record(agent) { const events = []; agent.on('event', (e) => events.push(e.event ? { ...e.event, sessionId: e.sessionId } : e)); return events; }
function answer(agent, allow) {
  const requests = [];
  agent.on('event', (e) => {
    const ev = e.event || e;
    if (ev.type !== 'approval.required') return;
    requests.push(ev);
    agent.sessions.get(e.sessionId).resolvePermission(ev.requestKey, allow);
  });
  return requests;
}

for (const proxy of [false, true]) {
  const via = proxy ? 'through the proxy process' : 'in process';

  test(`strict resume fails loudly and opens nothing, ${via}`, async (t) => {
    const s = setup(t);
    const agent = s.make({ proxy });
    const events = record(agent);
    await assert.rejects(agent.createSession({ resumeSessionId: 'does-not-exist', resumePolicy: 'strict' }), code('resume_failed'));
    assert.equal(s.calls('session/new'), 0);
    assert.equal(agent.sessions.size, 0);
    assert.ok(events.some((e) => e.type === 'session.resume_failed' && e.policy === 'strict'));
    assert.ok(!events.some((e) => e.type === 'session.ready'));
  });

  test(`the approval carries the announced diff, ${via}`, async (t) => {
    const s = setup(t);
    const agent = s.make({ proxy });
    const requests = answer(agent, true);
    const completed = [];
    agent.on('event', (e) => { if (e.event && e.event.type === 'tool.completed') completed.push(e.event); });
    const session = await agent.createSession({ workspace: s.folder('p') });
    const result = await session.run({ prompt: 'EDIT' });
    const a = requests[0].approval;
    assert.equal(a.kind, 'edit');
    assert.deepEqual(a.changes.map((c) => [c.operation, c.oldText, c.newText, c.truncated]), [['update', 'old\n', 'new\n', false]]);
    assert.equal(a.changesStatus, 'complete');
    assert.equal(a.complete, true);
    assert.equal(completed.length, 1);
    assert.deepEqual([completed[0].changes, completed[0].changesTruncated], [a.changes, false]);
    assert.equal(fs.readFileSync(path.join(s.dir, 'p', 'a.txt'), 'utf8'), 'new\n');
    assert.equal(result.text, 'I will edit a file. Edited.');
    assert.equal(result.finalText, 'Edited.');
    assert.equal(result.finalSource, 'last_message');
    assert.deepEqual(result.messages.map((m) => m.role), ['intermediate', 'final']);
  });
}

test('the default keeps opening a new session, and says so', async (t) => {
  const s = setup(t);
  const agent = s.make();
  const events = record(agent);
  const session = await agent.createSession({ resumeSessionId: 'does-not-exist' });
  assert.deepEqual(session.resume, { requested: true, status: 'replaced', reason: session.resume.reason });
  assert.ok(session.resume.reason);
  assert.equal(events.find((e) => e.type === 'session.ready').resume.status, 'replaced');
  assert.ok(events.some((e) => e.type === 'session.resume_failed'));
  assert.equal((await agent.createSession()).resume.status, 'new');
});

test('an agent-wide strict policy applies, and a wrong policy is refused', async (t) => {
  const s = setup(t);
  await assert.rejects(s.make({ resumePolicy: 'strict' }).createSession({ resumeSessionId: 'x' }), code('resume_failed'));
  assert.throws(() => s.make({ resumePolicy: 'maybe' }), code('invalid_config'));
  await assert.rejects(s.make().createSession({ resumePolicy: 'maybe' }), code('invalid_config'));
});

test('a saved session survives an application restart with id, folder and mode', async (t) => {
  const s = setup(t);
  const first = s.make({ sessionStore: createJsonFileSessionStore(s.storeFile) });
  const session = await first.createSession({ workspace: s.folder('one'), permissionMode: 'workspace-write' });
  await session.run({ prompt: 'SECRET-PROMPT' });
  await first.shutdown();
  const raw = fs.readFileSync(s.storeFile, 'utf8');
  assert.ok(!raw.includes('SECRET-PROMPT') && !raw.includes('cwd='), 'no prompt or answer is stored');

  const second = s.make({ sessionStore: createJsonFileSessionStore(s.storeFile) });
  const [saved] = await second.listSavedSessions();
  assert.equal(saved.id, session.id);
  assert.equal(saved.open, false);
  assert.equal(saved.lastTurn.status, 'completed');
  const again = await second.restoreSession(saved.id);
  assert.equal(again.id, session.id);
  assert.equal(again.providerSessionId, session.providerSessionId);
  assert.equal(again.resume.status, 'resumed');
  const r = await again.run({ prompt: 'hello' });
  assert.equal(r.finalText, `cwd=${path.join(s.dir, 'one')} mode=workspace-write turns=2`);
  assert.equal(s.calls('session/new'), 1);
  await assert.rejects(second.restoreSession(saved.id), code('busy'));
});

test('a failed restore keeps the record and creates nothing', async (t) => {
  const s = setup(t);
  const store = createMemorySessionStore();
  const before = s.make({ sessionStore: store });
  const session = await before.createSession({ workspace: s.folder('one') });
  await before.shutdown();
  const agent = s.make({ sessionStore: store });
  fs.writeFileSync(path.join(s.dir, 'provider.json'), '{}');
  await assert.rejects(agent.restoreSession(session.id), (err) => code('resume_failed')(err) && err.details.neverPrompted === true);
  assert.equal(s.calls('session/new'), 1);
  assert.equal((await agent.listSavedSessions()).length, 1);
  await assert.rejects(agent.restoreSession('unknown'), code('session_not_found'));
  assert.equal(await agent.forgetSession(session.id), true);
  assert.equal((await agent.listSavedSessions()).length, 0);
});

test('a missing workspace is refused on create and on restore', async (t) => {
  const s = setup(t);
  const agent = s.make({ sessionStore: createMemorySessionStore() });
  await assert.rejects(agent.createSession({ workspace: path.join(s.dir, 'nope') }), code('workspace_unavailable'));
  await assert.rejects(agent.createSession({ workspace: 'relative' }), code('invalid_config'));
  const session = await agent.createSession({ workspace: s.folder('gone') });
  await session.close();
  fs.rmdirSync(path.join(s.dir, 'gone'));
  await assert.rejects(agent.restoreSession(session.id), code('workspace_unavailable'));
  assert.equal(fs.existsSync(path.join(s.dir, 'gone')), false);
});

test('a provider crash is recorded and the session can be restored in the same application', async (t) => {
  const s = setup(t);
  const agent = s.make({ sessionStore: createMemorySessionStore() });
  const session = await agent.createSession({ workspace: s.folder('one') });
  await session.run({ prompt: 'hello' });
  await assert.rejects(session.run({ prompt: 'CRASH' }));
  assert.equal((await agent.listSavedSessions())[0].lastTurn.status, 'failed');
  const again = await agent.restoreSession(session.id);
  assert.equal(again.id, session.id);
  assert.match((await again.run({ prompt: 'hello' })).finalText, /turns=3$/);
  assert.equal(s.connections.length, 2);
});

test('a turn cut off by an application crash is listed as interrupted and not retried', async (t) => {
  const s = setup(t);
  const store = createMemorySessionStore();
  store.save({ id: 'a', appId: 'relay', providerId: 'fake', providerSessionId: 'p', workspace: s.dir, permissionMode: null, createdAt: '1', updatedAt: '1', lastTurn: { turnId: 't', status: 'running', startedAt: '1', endedAt: null } });
  store.save({ id: 'b', appId: 'other', providerId: 'fake', providerSessionId: 'q', workspace: s.dir, permissionMode: null, createdAt: '1', updatedAt: '1', lastTurn: null });
  const agent = s.make({ sessionStore: store });
  const list = await agent.listSavedSessions();
  assert.deepEqual(list.map((r) => [r.id, r.lastTurn.status]), [['a', 'interrupted']]);
  await assert.rejects(agent.restoreSession('b'), code('session_not_found'));
  assert.equal(s.calls('session/prompt'), 0);
});

test('a damaged session file is an error and is left unchanged', (t) => {
  const s = setup(t);
  const file = path.join(s.dir, 'bad.json');
  fs.writeFileSync(file, '{"version":1,"sess');
  const store = createJsonFileSessionStore(file);
  assert.throws(() => store.list(), code('storage_error'));
  assert.throws(() => store.save({ id: 'x' }), code('storage_error'));
  assert.equal(fs.readFileSync(file, 'utf8'), '{"version":1,"sess');
});

test('parallel sessions keep their own folder, mode, answer and approval', async (t) => {
  const s = setup(t);
  const agent = s.make();
  const requests = answer(agent, true);
  const folders = ['a', 'b', 'c'].map(s.folder);
  const sessions = await Promise.all(folders.map((workspace, i) => agent.createSession({ workspace, permissionMode: i === 1 ? 'workspace-write' : 'read-only' })));
  assert.equal(s.connections.length, 1, 'one runtime process');
  const results = await Promise.all(sessions.map((x) => x.run({ prompt: 'hello' })));
  results.forEach((r, i) => assert.equal(r.finalText, `cwd=${folders[i]} mode=${i === 1 ? 'workspace-write' : 'read-only'} turns=1`));
  await Promise.all([sessions[0].run({ prompt: 'EDIT' }), sessions[1].run({ prompt: 'EDIT' })]);
  assert.deepEqual(requests.map((r) => path.dirname(r.approval.changes[0].path)).sort(), folders.slice(0, 2).map((f) => path.dirname(`${f}/a.txt`)).sort());
  assert.equal(fs.existsSync(path.join(folders[2], 'a.txt')), false);
});

test('a rejected edit changes nothing and has no final answer', async (t) => {
  const s = setup(t);
  const agent = s.make();
  answer(agent, false);
  const session = await agent.createSession({ workspace: s.folder('p') });
  const r = await session.run({ prompt: 'EDIT' });
  assert.equal(fs.existsSync(path.join(s.dir, 'p', 'a.txt')), false);
  assert.equal(r.status, 'cancelled');
  assert.equal(r.finalText, null);
  assert.equal(r.outcome.permissionDenials, 1);
});

test('the default policy still rejects without asking', async (t) => {
  const s = setup(t);
  const agent = s.make({ permissionPolicy: undefined });
  const events = record(agent);
  await (await agent.createSession({ workspace: s.folder('p') })).run({ prompt: 'EDIT' });
  assert.ok(!events.some((e) => e.type === 'approval.required'));
  assert.equal(fs.existsSync(path.join(s.dir, 'p', 'a.txt')), false);
});

test('a command approval shows the exact command and names withheld keys', async (t) => {
  const s = setup(t);
  const agent = s.make();
  const requests = answer(agent, false);
  await (await agent.createSession()).run({ prompt: 'COMMAND' });
  const a = requests[0].approval;
  assert.equal(a.command, 'npm test && echo done');
  assert.equal(a.cwd, path.join(s.dir, 'default'));
  assert.equal(a.changesStatus, 'unknown');
  assert.deepEqual(a.redactedKeys, ['api_token']);
  assert.equal(a.complete, false);
  assert.ok(!JSON.stringify(requests[0]).includes('SECRET-VALUE'));
});

test('a missing or cut diff is reported', async (t) => {
  const s = setup(t);
  const agent = s.make();
  const requests = answer(agent, false);
  const session = await agent.createSession({ workspace: s.folder('p') });
  await session.run({ prompt: 'EDIT NO_DIFF' });
  await session.run({ prompt: 'EDIT BIG' });
  assert.deepEqual(requests.map((r) => [r.approval.changesStatus, r.approval.complete]), [['missing', false], ['partial', false]]);
  assert.equal(requests[1].approval.changes[0].truncated, true);
  const other = describeApproval({ toolCall: { toolCallId: 'x', kind: 'edit', locations: [{ path: '/a' }, { path: '/b' }], content: [{ type: 'diff', path: '/a', oldText: null, newText: 'n' }] } });
  assert.equal(other.changesStatus, 'partial');
  assert.equal(other.changes[0].operation, 'add');
});

test('unsafe, unknown and unsupported permission modes are refused', async (t) => {
  const s = setup(t);
  const agent = s.make();
  for (const mode of ['agent-full-access', 'agent', 'full']) await assert.rejects(agent.createSession({ permissionMode: mode }), code('invalid_config'));
  await assert.rejects(s.make({ provider: { permissionModes: undefined } }).createSession({ permissionMode: 'read-only' }), code('permission_mode_unavailable'));
  for (const extraEnv of [{ FAKE_NO_MODES: '1' }, { FAKE_MODE_STUCK: '1' }]) {
    const other = s.make({ extraEnv });
    await assert.rejects(other.createSession({ permissionMode: 'workspace-write' }), code('permission_mode_unavailable'));
    assert.equal(other.sessions.size, 0);
  }
});

test('the mode changes between turns only and is lowered again on a plain resume', async (t) => {
  const s = setup(t);
  const agent = s.make();
  const session = await agent.createSession({ workspace: s.folder('p') });
  await session.setPermissionMode('workspace-write');
  assert.match((await session.run({ prompt: 'hello' })).finalText, /mode=workspace-write/);
  assert.equal(await session.setPermissionMode('read-only'), 'read-only');
  await session.setPermissionMode('workspace-write');
  const running = session.run({ prompt: 'HANG' });
  await assert.rejects(session.setPermissionMode('read-only'), code('busy'));
  await session.cancel();
  assert.equal((await running).status, 'cancelled');
  const id = session.providerSessionId;
  await agent.shutdown();
  const resumed = await s.make().createSession({ resumeSessionId: id, workspace: path.join(s.dir, 'p') });
  assert.equal(resumed.permissionMode, 'read-only');
  assert.match((await resumed.run({ prompt: 'hello' })).finalText, /mode=read-only/);
});

test('a provider that leaves the requested mode is stopped', async (t) => {
  const s = setup(t);
  const agent = s.make();
  const events = record(agent);
  const session = await agent.createSession({ permissionMode: 'read-only' });
  assert.equal((await session.run({ prompt: 'MODE_DRIFT' })).status, 'cancelled');
  assert.ok(events.some((e) => e.type === 'session.permission_mode_changed' && e.actual === null));
});

test('a cancel made while the turn is being prepared is honored', async (t) => {
  const s = setup(t);
  const agent = s.make({ sessionStore: createMemorySessionStore() });
  const session = await agent.createSession({ permissionMode: 'read-only' });
  const running = session.run({ prompt: 'hello' });
  await session.cancel();
  assert.equal((await running).status, 'cancelled');
  assert.equal(s.calls('session/prompt'), 0);
  assert.equal((await agent.listSavedSessions())[0].lastTurn.status, 'cancelled');
});

test('final answer: tool at the end, early stop, and providers without message ids', async (t) => {
  const s = setup(t);
  const session = await s.make().createSession();
  const tool = await session.run({ prompt: 'ENDS_WITH_TOOL' });
  assert.deepEqual([tool.text, tool.finalText, tool.finalSource], ['working', null, null]);
  const cut = await session.run({ prompt: 'MAX' });
  assert.deepEqual([cut.finalText, cut.finalComplete], ['cut', false]);
  const c = new ResponseCollector();
  c.onEvent({ type: 'message.delta', text: 'thinking ' });
  c.onEvent({ type: 'tool.started' });
  c.onEvent({ type: 'message.delta', text: 'done' });
  assert.deepEqual([c.finish({ status: 'completed' }).finalText, c.finish({ status: 'completed' }).finalSource], ['done', 'after_last_tool']);
  const plain = new ResponseCollector();
  plain.onEvent({ type: 'message.delta', text: 'one' });
  assert.equal(plain.finish({ status: 'completed' }).finalSource, 'undivided');
});

test('personal skills: confirmed rules, or no start', async (t) => {
  const s = setup(t);
  const run = (mode) => personalSkillRules({ command: process.execPath, prefixArgs: [APP_SERVER], cwd: s.dir, env: { ...process.env, FAKE_SKILLS: mode } });
  const rules = await run('ok');
  assert.deepEqual(rules.map((r) => r.path), ['/home/u/.agents/skills/a/SKILL.md', 'C:\\u\\b\\SKILL.md']);
  await assert.rejects(run('stuck'), code('isolation_unavailable'));
  await assert.rejects(run('odd'), code('isolation_unavailable'));
  await assert.rejects(personalSkillRules({ command: path.join(s.dir, 'missing.exe'), cwd: s.dir, env: process.env }), code('isolation_unavailable'));
  const merged = JSON.parse(withSkillRules('{"a":1,"skills":{"config":[{"name":"x","enabled":false}]}}', rules));
  assert.equal(merged.a, 1);
  assert.equal(merged.skills.config.length, 3);
  assert.deepEqual(JSON.parse(withSkillRules('{"features":{"apps":false}}', [])).features, { apps: false, plugins: false });

  let received;
  const provider = { async disablePersonalSkills() { return { skillRules: rules }; } };
  const agent = s.make({ personalSkills: 'disabled', provider });
  const spec = agent.providers.get('fake');
  const connect = spec.connect;
  spec.connect = (d, p, extra) => { received = extra; return connect(d, p); };
  await agent.createSession();
  assert.equal(received.skillRules.length, 2);
  await assert.rejects(s.make({ personalSkills: 'disabled' }).createSession(), code('isolation_unavailable'));
  assert.equal(s.make().describePersonalSkills().canDisable, 'unknown');
});

test('Codex declares only the two sandboxed modes', () => {
  const codex = buildBuiltinProviders({ runtimeDir: os.tmpdir() }).find((p) => p.id === 'openai-codex');
  assert.deepEqual(Object.values(codex.permissionModes.modes), ['read-only', 'workspace-write']);
});
