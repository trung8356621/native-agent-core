'use strict';
// Host MCP tools under a provider's own spelling (OpenCode 2.5.1 sends `server_tool`): recognized only when the
// host declared them for the session (appTools `server/tool`, server registered on the session). Recognition is
// not permission; undeclared, foreign, spoofed and colliding names fail closed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgent, createPermissionEngine, createSecuredConnection, AcpProxyConnection, buildBuiltinProviders, createMemoryRuleStore } = require('../..');
const { createMcpToolRegistry, sessionToolCheck } = require('../../src/security/mcp-tools');
const { normalizeRequest } = require('../../src/security/operations');
const oc = require('../../src/providers/opencode-security');
const ag = require('../../src/providers/antigravity-security');

const fake = path.resolve(__dirname, '../fixtures/fake-acp-agent.js');
const server = (name) => ({ name, type: 'http', url: 'http://127.0.0.1:9/mcp', headers: [] });
const OC = { isDenied: oc.isDeniedTool, nativeTools: oc.KNOWN_TOOLS };

// ── Registry and inventory check ────────────────────────────────────────────────────────────────────────────────

test('registry: only qualified appTools keys of servers registered on the session', () => {
  const r = createMcpToolRegistry({ servers: ['research'], appTools: { 'research/serp_search': 'serp.search', 'other/serp_search': 'x', serp_search: 'y', 'a/b/c': 'z', '/x': 'z', 'research/': 'z' } });
  assert.equal(r.size, 1);
  for (const name of ['research_serp_search', 'mcp__research__serp_search', 'mcp_research_serp_search', 'research.serp_search', 'research/serp_search']) {
    assert.deepEqual(r.resolve(name), { server: 'research', tool: 'serp_search' }, name);
  }
  for (const name of ['serp_search', 'other_serp_search', 'research_serp_search_x', 'xresearch_serp_search', 'research_web_fetch', 'RESEARCH_serp_search', '', null, 42]) {
    assert.equal(r.resolve(name), null, String(name));
  }
  assert.equal(createMcpToolRegistry({ servers: [], appTools: { 'research/serp_search': 'serp.search' } }).size, 0, 'no server on the session → nothing');
  assert.equal(createMcpToolRegistry({ servers: ['research'], appTools: null }).size, 0);
});

test('registry: a spelling two declared tools share resolves to nothing (fail closed)', () => {
  const r = createMcpToolRegistry({ servers: ['a', 'a_b'], appTools: { 'a/b_c': 'one', 'a_b/c': 'two', 'a/d': 'three' } });
  assert.equal(r.resolve('a_b_c'), null);
  assert.equal(r.ambiguous('a_b_c'), true);
  assert.deepEqual(r.resolve('a/b_c'), { server: 'a', tool: 'b_c' }, 'the qualified form stays unique');
  assert.deepEqual(r.resolve('a_d'), { server: 'a', tool: 'd' });
  const known = sessionToolCheck(oc.isKnownTool, r, OC);
  assert.equal(known('a_b_c'), false);
  assert.equal(known('a_d'), true);
});

test('inventory: OpenCode built-ins stay known; declared MCP tools join; denied and native collisions never do', () => {
  const r = createMcpToolRegistry({ servers: ['research', 'apply', 'opencode'], appTools: { 'research/serp_search': 'serp.search', 'apply/patch': 'p', 'opencode/models': 'm' } });
  const known = sessionToolCheck(oc.isKnownTool, r, OC);
  assert.equal(known('read'), true);
  assert.equal(known('webfetch'), true);
  assert.equal(known('research_serp_search'), true);
  assert.equal(known('research_web_search'), false, 'undeclared tool of a registered server');
  assert.equal(known('evil_serp_search'), false);
  assert.equal(known('apply_patch'), false, 'built-in apply_patch collides with apply/patch');
  assert.equal(known('opencode_models'), false, 'opencode_* is always denied');
  assert.equal(known('execute'), false);
  // No declaration → exactly the provider's own check (unchanged behavior).
  assert.equal(sessionToolCheck(oc.isKnownTool, createMcpToolRegistry({}), OC), oc.isKnownTool);
  assert.equal(sessionToolCheck(null, r, OC), null);
});

test('inventory: Antigravity is unchanged (MCP calls arrive as call_mcp_tool)', () => {
  const r = createMcpToolRegistry({ servers: ['research'], appTools: { 'research/serp_search': 'serp.search' } });
  const known = sessionToolCheck(ag.isKnownTool, r, { nativeTools: ag.KNOWN_TOOLS });
  for (const name of ag.KNOWN_TOOLS) assert.equal(known(name), ag.isKnownTool(name), name);
  assert.equal(known('call_mcp_tool'), true);
  assert.equal(known('totally_unknown'), false);
});

test('permission mapping: two servers claiming one spelling, or a built-in name, map to nothing', () => {
  const two = normalizeRequest({ toolCall: { toolCallId: 't1', name: 'a_b_c', kind: 'other' } }, { cwd: os.tmpdir(), mapper: oc.opencodeMapper, mcpServers: ['a', 'a_b'], appTools: { 'a/b_c': 'one', 'a_b/c': 'two' } });
  assert.equal(two.operation, 'unknown');
  assert.equal(two.mcp, undefined);
  const builtin = normalizeRequest({ toolCall: { toolCallId: 't2', name: 'apply_patch', kind: 'edit', rawInput: { path: 'x' } } }, { cwd: os.tmpdir(), mapper: oc.opencodeMapper, mcpServers: ['apply'], appTools: { 'apply/patch': 'p' } });
  assert.equal(builtin.operation, 'unknown');
  assert.ok(builtin.problems.some((p) => /both a provider tool and an MCP tool/.test(p)));
  const ok = normalizeRequest({ toolCall: { toolCallId: 't3', name: 'research_serp_search', kind: 'other' } }, { cwd: os.tmpdir(), mapper: oc.opencodeMapper, mcpServers: ['research'], appTools: { 'research/serp_search': 'serp.search' } });
  assert.equal(ok.operation, 'app');
  assert.deepEqual(ok.resources, [{ type: 'capability', value: 'serp.search' }]);
});

// ── Secured session with the OpenCode inventory and mapper (mock ACP process, OpenCode spelling) ────────────────

function ocAgent(t, { onRequest, appTools = { 'research/serp_search': 'serp.search' }, servers = ['research'] } = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-tools-'));
  const rt = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-tools-rt-'));
  const mock = buildBuiltinProviders({ settings: () => ({}), runtimeDir: rt, includeMock: true, mockAgentPath: fake }).find((p) => p.id === 'mock-acp');
  // Same process and job as the mock, judged with OpenCode's real inventory, deny list and mapper.
  const shaped = { ...mock, id: 'oc-shaped', security: { ...mock.security, mapper: oc.opencodeMapper, isKnownTool: oc.isKnownTool, isDeniedTool: oc.isDeniedTool, knownTools: oc.KNOWN_TOOLS } };
  const asked = [];
  const agent = createAgent({
    appId: 'mcp-tools', workspace, jobsDir: path.join(workspace, '.runtime/jobs'), provider: 'oc-shaped', providers: [shaped], profile: 'restricted',
    permissions: { onRequest: (view, ctx) => { asked.push(view); return onRequest ? onRequest(view, ctx) : 'deny'; } },
    mcpServers: servers.map(server), appTools,
  });
  t.after(async () => { await agent.shutdown(); for (const d of [workspace, rt]) fs.rmSync(d, { recursive: true, force: true }); });
  return { agent, asked };
}
const runOf = async (s, prompt) => { try { return await s.run({ prompt }); } catch (err) { return { status: 'error', kind: err.kind, message: err.message, security: err.security, outcome: err.outcome }; } };

test('OpenCode spelling: a declared and permitted MCP tool runs (permission asked as operation app)', async (t) => {
  const { agent, asked } = ocAgent(t, { onRequest: (v) => (v.operation === 'app' && v.resources[0].value === 'serp.search' ? 'allow' : 'deny') });
  const s = await agent.createSession();
  const r = await runOf(s, 'CANARY_MCP tool=research_serp_search');
  assert.equal(r.status, 'completed', JSON.stringify(r));
  assert.equal(r.security.trusted, true);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].operation, 'app');
});

test('OpenCode spelling: a declared but not permitted MCP tool is rejected by the permission engine', async (t) => {
  const { agent, asked } = ocAgent(t, { onRequest: () => 'deny' });
  const s = await agent.createSession();
  const r = await runOf(s, 'CANARY_MCP tool=research_serp_search');
  assert.notEqual(r.status, 'completed');
  assert.notEqual(r.kind, 'security_violation', 'reached the permission engine instead of tool.unexpected');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].operation, 'app');
});

test('OpenCode spelling: undeclared, spoofed and foreign tools stop the turn before any permission request', async (t) => {
  const { agent, asked } = ocAgent(t, { onRequest: () => 'allow', appTools: { 'research/serp_search': 'serp.search', 'other/serp_search': 'serp.search' } });
  for (const name of ['research_delete_all', 'serp_search', 'research_serp_search_x', 'xresearch_serp_search', 'other_serp_search', 'opencode_models']) {
    const s = await agent.createSession();
    const r = await runOf(s, `CANARY_MCP tool=${name}`);
    assert.equal(r.kind, 'security_violation', `${name}: ${JSON.stringify(r).slice(0, 200)}`);
    assert.match(r.message, /tool\.unexpected/, name);
    await s.close();
  }
  assert.equal(asked.length, 0, 'the host was never asked');
});

// The unknown tool stops the turn at `pending`. When the provider's next update is delivered in the same tick (seen on
// Ubuntu CI), the turn also records an unconfirmed tool.ambiguous_state for that call, listed before tool.unexpected.
test('OpenCode spelling: the confirmed cause is reported when the next tool update arrives in the same tick', async (t) => {
  const { agent, asked } = ocAgent(t, { onRequest: () => 'allow' });
  const discarded = [];
  agent.on('event', (e) => { if (e.type === 'security' && e.security.type === 'turn.discarded') discarded.push(e.security.reason); });
  const s = await agent.createSession();
  const emit = s.conn.emit;
  s.conn.emit = function deliver(name, sessionId, event) {
    const out = emit.apply(this, arguments);
    if (name === 'session-event' && event.type === 'tool.started') emit.call(this, name, sessionId, { type: 'tool.updated', toolCallId: event.toolCallId, name: null, status: 'in_progress', title: event.title });
    return out;
  };
  const r = await runOf(s, 'CANARY_MCP tool=research_delete_all');
  assert.equal(r.kind, 'security_violation');
  assert.deepEqual(r.security.violations.map((v) => [v.type, v.confirmed]), [['tool.ambiguous_state', false], ['tool.unexpected', true]], 'every violation is kept');
  assert.match(r.message, /tool\.unexpected/);
  assert.deepEqual(discarded, ['tool.unexpected']);
  assert.equal(r.security.trusted, false);
  assert.equal(asked.length, 0);
});

test('OpenCode spelling: a built-in tool still works next to declared MCP tools', async (t) => {
  const { agent, asked } = ocAgent(t, { onRequest: (v) => (v.operation === 'file.read' ? 'allow' : 'deny') });
  const s = await agent.createSession();
  fs.writeFileSync(path.join(s.cwd || agent.workspace, 'notes.md'), 'hello');
  const r = await runOf(s, 'CANARY_READ path=notes.md');
  assert.equal(r.status, 'completed', JSON.stringify(r).slice(0, 300));
  assert.equal(asked[0].operation, 'file.read');
});

test('OpenCode spelling: colliding servers fail closed even when the host would allow', async (t) => {
  const { agent, asked } = ocAgent(t, { onRequest: () => 'allow', servers: ['a', 'a_b'], appTools: { 'a/b_c': 'one', 'a_b/c': 'two' } });
  const s = await agent.createSession();
  const r = await runOf(s, 'CANARY_MCP tool=a_b_c');
  assert.equal(r.kind, 'security_violation');
  assert.equal(asked.length, 0);
});

// ── Secured connection: the inventory is per session ────────────────────────────────────────────────────────────

test('secured connection: a tool of another session\'s server is unexpected in this session', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nac-mcp-sess-')));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws);
  const mock = buildBuiltinProviders({ settings: () => ({}), runtimeDir: path.join(root, 'rt'), includeMock: true, mockAgentPath: fake }).find((p) => p.id === 'mock-acp');
  const security = { ...mock.security, mapper: oc.opencodeMapper, isKnownTool: oc.isKnownTool, isDeniedTool: oc.isDeniedTool, knownTools: oc.KNOWN_TOOLS };
  const engine = createPermissionEngine({ appId: 'mcp-sess', profile: 'restricted', rules: [{ effect: 'allow', operations: ['app'], resources: ['serp.search'] }], store: createMemoryRuleStore(), timeoutMs: 3000 });
  const conn = createSecuredConnection({ security, connect: (runtime, policy) => new AcpProxyConnection({ runtime, policy, clientInfo: { name: 't', version: '0' } }), engine, workspace: ws, jobsDir: path.join(root, 'jobs'), appTools: { 'research/serp_search': 'serp.search' } });
  const violations = [];
  conn.on('security', (e) => violations.push(e));
  conn.on('session-event', (sid, e) => { if (e && /^tool\./.test(e.type) && e.violation) violations.push(e); });
  try {
    await conn.start();
    const a = await conn.newSession({ cwd: ws, mcpServers: [server('research')] });
    const b = await conn.newSession({ cwd: ws, mcpServers: [] });
    const sidA = typeof a === 'string' ? a : a.sessionId;
    const sidB = typeof b === 'string' ? b : b.sessionId;
    assert.equal(await conn.prompt(sidA, 'CANARY_MCP tool=research_serp_search'), 'end_turn', 'declared in session A');
    const monitorB = conn.sessions.get(sidB).monitor;
    const monitorA = conn.sessions.get(sidA).monitor;
    assert.equal(monitorA.isKnownTool('research_serp_search'), true);
    assert.equal(monitorB.isKnownTool('research_serp_search'), false, 'session B has no research server');
    assert.equal(await conn.prompt(sidB, 'CANARY_MCP tool=research_serp_search'), 'cancelled', 'not mapped in B: denied');
  } finally {
    conn.stop();
    await new Promise((r) => setTimeout(r, 500));
  }
});
