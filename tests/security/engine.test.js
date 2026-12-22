'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createPermissionEngine, createMemoryRuleStore, createJsonFileRuleStore, normalizeRequest, OPERATIONS,
} = require('../../src/security');

function workspace() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nac-engine-')));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'x');
  fs.writeFileSync(path.join(ws, '.env'), 'SECRET=1');
  return { root, ws };
}

function req(operation, resources, extra = {}) {
  return { toolCallId: extra.toolCallId || 't1', toolName: extra.toolName || 'tool', operation, resources, problems: extra.problems || [], optionKinds: ['allow_once', 'reject_once'] };
}
const p = (value) => ({ type: 'path', value });

test('allow, exclude and unknown decisions with fixed precedence', async () => {
  const { ws } = workspace();
  const asked = [];
  const engine = createPermissionEngine({
    appId: 'app', profile: 'restricted',
    rules: [
      { effect: 'allow', operations: ['file.read', 'directory.list', 'search'], resources: [`${ws}/**`] },
      { effect: 'exclude', operations: ['file.read'], resources: [path.join(ws, 'src', 'private.js')] },
      { effect: 'allow', operations: ['file.read'], resources: [path.join(ws, 'src', 'private.js')] },
    ],
    onRequest: async (r) => { asked.push(r); return { decision: 'deny' }; },
  });
  const ok = await engine.evaluate(req('file.read', [p(path.join(ws, 'src', 'a.js'))]));
  assert.equal(ok.decision, 'allow');
  assert.equal(ok.layer, 'allow');
  const excluded = await engine.evaluate(req('file.read', [p(path.join(ws, 'src', 'private.js'))]));
  assert.equal(excluded.decision, 'reject', 'exclusion beats a later allow');
  assert.equal(excluded.layer, 'exclusion');
  const env = await engine.evaluate(req('file.read', [p(path.join(ws, '.env'))]));
  assert.equal(env.decision, 'reject', 'sensitive file inside an allowlisted workspace');
  assert.equal(env.protected, true);
  const write = await engine.evaluate(req('file.write', [p(path.join(ws, 'src', 'a.js'))]));
  assert.equal(write.decision, 'reject', 'read permission is not write permission');
  assert.equal(write.layer, 'host');
  assert.equal(asked.length, 1, 'only the unknown request reached the host');
  assert.equal(asked[0].operation, 'file.write');
  assert.ok(!asked.some((r) => r.resources.some((x) => /\.env$/.test(x.value))), 'protected resources are never offered to the host');
});

test('profile restrictions beat application allow rules; provider restrictions beat everything', async () => {
  const { ws } = workspace();
  const restricted = createPermissionEngine({ appId: 'app', profile: 'restricted', rules: [{ effect: 'allow', operations: '*' }], onRequest: async () => 'allow' });
  assert.equal((await restricted.evaluate(req('shell', [{ type: 'command', value: 'ls' }]))).layer, 'profile');
  assert.equal((await restricted.evaluate(req('subagent', [{ type: 'subagent', value: 'x' }]))).decision, 'reject');
  const porting = createPermissionEngine({ appId: 'app', profile: 'skill-porting', rules: [{ effect: 'allow', operations: '*' }], onRequest: async () => 'allow' });
  for (const op of ['file.read', 'file.write', 'network', 'mcp', 'app', 'directory.list']) {
    assert.equal((await porting.evaluate(req(op, [p(path.join(ws, 'src', 'a.js'))]))).decision, 'reject', op);
  }
  const provider = await restricted.evaluate(req('file.read', [p(path.join(ws, 'src', 'a.js'))]), { providerRestriction: () => 'denied by provider' });
  assert.equal(provider.layer, 'provider');
  assert.equal((await restricted.evaluate(req('unknown', []))).decision, 'reject');
  assert.equal((await restricted.evaluate(req('file.read', [], { problems: ['no path'] }))).decision, 'reject', 'missing resource information');
});

test('unknown requests are rejected in background, unattended, without callback, on failure and timeout', async () => {
  const { ws } = workspace();
  const r = () => req('file.read', [p(path.join(ws, 'src', 'a.js'))]);
  const allowAll = async () => ({ decision: 'allow' });
  assert.equal((await createPermissionEngine({ appId: 'a', onRequest: allowAll }).evaluate(r(), { background: true })).decision, 'reject');
  assert.equal((await createPermissionEngine({ appId: 'a', onRequest: allowAll, interactive: false }).evaluate(r())).decision, 'reject');
  assert.equal((await createPermissionEngine({ appId: 'a' }).evaluate(r())).decision, 'reject');
  assert.equal((await createPermissionEngine({ appId: 'a', onRequest: async () => { throw new Error('ui crashed'); } }).evaluate(r())).decision, 'reject');
  assert.equal((await createPermissionEngine({ appId: 'a', onRequest: async () => ({ decision: 'maybe' }) }).evaluate(r())).decision, 'reject');
  const slow = createPermissionEngine({ appId: 'a', timeoutMs: 50, onRequest: () => new Promise((res) => setTimeout(() => res('allow'), 500)) });
  const t0 = Date.now();
  const timed = await slow.evaluate(r());
  assert.equal(timed.decision, 'reject');
  assert.ok(Date.now() - t0 < 400, 'timeout does not wait for the callback');
  const ac = new AbortController();
  const hanging = createPermissionEngine({ appId: 'a', onRequest: () => new Promise(() => {}) });
  const pending = hanging.evaluate(r(), { signal: ac.signal });
  ac.abort();
  assert.equal((await pending).decision, 'reject', 'cancellation rejects');
});

test('scopes: once, session (isolated per session) and persistent (scoped by app, user, operation, resource)', async () => {
  const { ws, root } = workspace();
  const file = path.join(ws, 'src', 'a.js');
  let answer = { decision: 'allow', scope: 'once' };
  let calls = 0;
  const store = createMemoryRuleStore();
  const engine = createPermissionEngine({ appId: 'app', userId: 'u1', store, onRequest: async () => { calls++; return answer; } });
  await engine.evaluate(req('file.read', [p(file)]), { sessionId: 's1' });
  await engine.evaluate(req('file.read', [p(file)]), { sessionId: 's1' });
  assert.equal(calls, 2, 'once is not remembered');
  answer = { decision: 'allow', scope: 'session' };
  await engine.evaluate(req('file.read', [p(file)]), { sessionId: 's1' });
  const again = await engine.evaluate(req('file.read', [p(file)]), { sessionId: 's1' });
  assert.equal(again.scope, 'session');
  assert.equal(calls, 3);
  answer = { decision: 'deny', scope: 'once' };
  assert.equal((await engine.evaluate(req('file.read', [p(file)]), { sessionId: 's2' })).decision, 'reject', 'session grants do not leak to other sessions');
  assert.equal((await engine.evaluate(req('file.edit', [p(file)]), { sessionId: 's1' })).decision, 'reject', 'session grant is per operation');
  engine.clearSession('s1');
  assert.equal((await engine.evaluate(req('file.read', [p(file)]), { sessionId: 's1' })).decision, 'reject');

  answer = { decision: 'allow', scope: 'persistent' };
  await engine.evaluate(req('file.edit', [p(file)]), { sessionId: 's3' });
  const rules = await engine.listRules();
  assert.equal(rules.length, 1);
  assert.deepEqual([rules[0].appId, rules[0].userId, rules[0].operation, rules[0].effect], ['app', 'u1', 'file.edit', 'allow']);
  calls = 0;
  assert.equal((await engine.evaluate(req('file.edit', [p(file)]), { sessionId: 's4' })).scope, 'persistent');
  assert.equal(calls, 0);
  const otherUser = createPermissionEngine({ appId: 'app', userId: 'u2', store, onRequest: async () => ({ decision: 'deny' }) });
  assert.equal((await otherUser.evaluate(req('file.edit', [p(file)]))).decision, 'reject', 'persistent rules are scoped by user');
  const otherApp = createPermissionEngine({ appId: 'other', userId: 'u1', store, onRequest: async () => ({ decision: 'deny' }) });
  assert.equal((await otherApp.evaluate(req('file.edit', [p(file)]))).decision, 'reject', 'persistent rules are scoped by application');
  const otherFile = path.join(ws, 'src', 'b.js');
  answer = { decision: 'deny', scope: 'persistent' };
  assert.equal((await engine.evaluate(req('file.edit', [p(otherFile)]))).decision, 'reject');
  calls = 0;
  answer = { decision: 'allow', scope: 'once' };
  assert.equal((await engine.evaluate(req('file.edit', [p(otherFile)]))).layer, 'exclusion', '"always deny" is remembered');
  assert.equal(calls, 0);

  const porting = createPermissionEngine({ appId: 'app', profile: 'skill-porting', store });
  assert.equal((await porting.evaluate(req('file.edit', [p(file)]))).decision, 'reject', 'stored allows never open the porting profile');

  const jsonFile = path.join(root, 'rules.json');
  const js = createJsonFileRuleStore(jsonFile);
  js.add({ appId: 'app', userId: 'u1', operation: 'file.read', resource: file.toLowerCase(), effect: 'allow' });
  assert.equal(createJsonFileRuleStore(jsonFile).list({ appId: 'app', userId: 'u1' }).length, 1);
  assert.throws(() => createJsonFileRuleStore('relative.json'));
});

test('multi-resource requests need every resource covered; concurrent requests are independent', async () => {
  const { ws, root } = workspace();
  const engine = createPermissionEngine({ appId: 'app', rules: [{ effect: 'allow', operations: ['file.read'], resources: [`${ws}/**`] }] });
  const mixed = await engine.evaluate(req('file.read', [p(path.join(ws, 'src', 'a.js')), p(path.join(root, 'outside.txt'))]));
  assert.equal(mixed.decision, 'reject');
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = createPermissionEngine({ appId: 'app', onRequest: async (r) => { if (r.toolCallId === 'slow') await gate; return { decision: r.toolCallId === 'slow' ? 'deny' : 'allow' }; } });
  const a = slow.evaluate(req('file.read', [p(path.join(ws, 'src', 'a.js'))], { toolCallId: 'slow' }));
  const b = await slow.evaluate(req('file.read', [p(path.join(ws, 'src', 'a.js'))], { toolCallId: 'fast' }));
  assert.equal(b.decision, 'allow', 'a pending request does not block another one');
  release();
  assert.equal((await a).decision, 'reject');
});

test('normalizeRequest: OpenCode-shaped requests, traversal, mismatched locations, missing info', () => {
  const { ws, root } = workspace();
  const { opencodeMapper } = require('../../src/providers/opencode-security');
  const ctx = { cwd: ws, mapper: opencodeMapper };
  const read = normalizeRequest({ toolCall: { toolCallId: 'r1', name: 'read', kind: 'read', title: 'a.js', locations: [{ path: path.join(ws, 'src', 'a.js') }], rawInput: { path: 'src/a.js' } }, options: [{ kind: 'allow_once' }, { kind: 'reject_once' }] }, ctx);
  assert.equal(read.operation, OPERATIONS.FILE_READ);
  assert.deepEqual(read.resources, [{ type: 'path', value: path.join(ws, 'src', 'a.js') }]);
  assert.deepEqual(read.problems, []);
  const write = normalizeRequest({ toolCall: { name: 'write', kind: 'edit', locations: [], rawInput: { path: '../escape.txt', content: 'x' } } }, ctx);
  assert.equal(write.operation, OPERATIONS.FILE_WRITE, 'OpenCode write is a write, not an edit');
  assert.equal(write.resources[0].value, path.join(root, 'escape.txt'));
  const mismatch = normalizeRequest({ toolCall: { name: 'read', kind: 'read', locations: [{ path: path.join(root, 'other.txt') }], rawInput: { path: 'src/a.js' } } }, ctx);
  assert.ok(mismatch.problems.length > 0, 'arguments and locations disagree');
  const missing = normalizeRequest({ toolCall: { name: 'read', kind: 'read', locations: [], rawInput: {} } }, ctx);
  assert.ok(missing.problems.length > 0);
  const grep = normalizeRequest({ toolCall: { name: 'grep', kind: 'search', rawInput: { pattern: 'x' } } }, ctx);
  assert.deepEqual(grep.resources, [{ type: 'path', value: ws }], 'grep defaults to the session directory');
  const shell = normalizeRequest({ toolCall: { name: 'shell', kind: 'execute', rawInput: { command: 'ls', cwd: ws } } }, ctx);
  assert.equal(shell.operation, OPERATIONS.SHELL);
  const fetchBad = normalizeRequest({ toolCall: { name: 'webfetch', kind: 'fetch', rawInput: { url: 'file:///etc/passwd' } } }, ctx);
  assert.ok(fetchBad.problems.length > 0);
  const unknown = normalizeRequest({ toolCall: { name: 'skill', kind: 'other', rawInput: { name: 'x' } } }, ctx);
  assert.equal(unknown.operation, OPERATIONS.UNKNOWN);
  const ads = normalizeRequest({ toolCall: { name: 'read', kind: 'read', rawInput: { path: 'src/a.js:stream' } } }, { ...ctx, platform: 'win32', cwd: 'C:\\ws', exists: (x) => /^c:\\(ws)?$/i.test(x) || x === 'C:\\', realpath: (x) => x });
  assert.ok(ads.problems.some((x) => /ALTERNATE_STREAM/.test(x)));
  const mcp = normalizeRequest({ toolCall: { name: 'seo_get_page', kind: 'other', rawInput: {} } }, { ...ctx, mcpServers: ['seo'] });
  assert.equal(mcp.operation, OPERATIONS.MCP);
  assert.equal(mcp.resources[0].value, 'seo/get_page');
  const app = normalizeRequest({ toolCall: { name: 'publish_post', kind: 'other' } }, { ...ctx, appTools: { publish_post: 'cms.publish' } });
  assert.equal(app.operation, OPERATIONS.APP);
});

test('appTools also match MCP tools a provider wraps or prefixes (call_mcp_tool, server_tool)', () => {
  const { antigravityMapper } = require('../../src/providers/antigravity-security');
  const ws = process.cwd();
  const base = { cwd: ws, mcpServers: ['shop'] };
  const wrapped = { toolCall: { name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'shop', ToolName: 'browser_snapshot', Arguments: '{}' } } };
  // Without appTools the request stays an MCP request (unchanged behavior).
  const plain = normalizeRequest(wrapped, { ...base, mapper: antigravityMapper });
  assert.equal(plain.operation, OPERATIONS.MCP);
  assert.equal(plain.resources[0].value, 'shop/browser_snapshot');
  // Bare MCP tool name, as documented for appTools.
  const bare = normalizeRequest(wrapped, { ...base, mapper: antigravityMapper, appTools: { browser_snapshot: 'browser.snapshot' } });
  assert.equal(bare.operation, OPERATIONS.APP);
  assert.deepEqual(bare.resources, [{ type: 'capability', value: 'browser.snapshot' }]);
  assert.deepEqual(bare.mcp, { server: 'shop', tool: 'browser_snapshot' });
  // "server/tool" wins over the bare name.
  const qualified = normalizeRequest(wrapped, { ...base, mapper: antigravityMapper, appTools: { browser_snapshot: 'generic', 'shop/browser_snapshot': 'shop.snapshot' } });
  assert.equal(qualified.resources[0].value, 'shop.snapshot');
  // Prefixed names (OpenCode style) resolve the same way.
  const prefixed = normalizeRequest({ toolCall: { name: 'shop_browser_click', kind: 'other', rawInput: {} } }, { ...base, appTools: { browser_click: 'browser.click' } });
  assert.equal(prefixed.operation, OPERATIONS.APP);
  assert.equal(prefixed.resources[0].value, 'browser.click');
  // A server that is not registered on the session is not trusted to carry an app tool.
  const foreign = normalizeRequest({ toolCall: { name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'other', ToolName: 'browser_snapshot' } } }, { ...base, mapper: antigravityMapper, appTools: { browser_snapshot: 'browser.snapshot' } });
  assert.notEqual(foreign.operation, OPERATIONS.APP);
  // A provider tool named like an app tool still matches by its own name first (unchanged behavior).
  const direct = normalizeRequest({ toolCall: { name: 'browser_snapshot', kind: 'other' } }, { ...base, appTools: { browser_snapshot: 'browser.snapshot' } });
  assert.equal(direct.operation, OPERATIONS.APP);
});

test('network and capability rules match exactly; URL with secrets in path is excluded', async () => {
  const engine = createPermissionEngine({ appId: 'app', rules: [
    { effect: 'allow', operations: ['network'], resources: ['https://example.com/'] },
    { effect: 'allow', operations: ['app'], resources: ['cms.read*'] },
  ] });
  const url = (v) => ({ type: 'url', value: new URL(v).href, origin: new URL(v).origin });
  assert.equal((await engine.evaluate(req('network', [url('https://example.com/page')]))).decision, 'allow');
  assert.equal((await engine.evaluate(req('network', [url('https://example.com.evil.test/')]))).decision, 'reject');
  assert.equal((await engine.evaluate(req('network', [url('https://example.com/.env')]))).decision, 'reject');
  assert.equal((await engine.evaluate(req('app', [{ type: 'capability', value: 'cms.read_page' }]))).decision, 'allow');
  assert.equal((await engine.evaluate(req('app', [{ type: 'capability', value: 'cms.publish' }]))).decision, 'reject');
  assert.throws(() => createPermissionEngine({ appId: 'app', rules: [{ effect: 'allow', operations: ['file.read'], resources: ['relative/dir/**'] }] }), /safe absolute path/);
  assert.throws(() => createPermissionEngine({ appId: 'app', rules: [{ effect: 'allow', operations: ['teleport'] }] }), /unknown operation/);
});

test('per-call host callback: used when the engine has none; explicit interactive:false still wins', async () => {
  const req = { toolCallId: 't', toolName: 'write', operation: 'file.write', resources: [{ type: 'path', value: process.platform === 'win32' ? 'C:\\nac-test\\a.txt' : '/nac-test/a.txt' }], problems: [] };
  const open = createPermissionEngine({ appId: 'a', profile: 'restricted', exists: () => false, realpath: (p) => p });
  const asked = [];
  const r1 = await open.evaluate(req, { sessionId: 's', onRequest: (view) => { asked.push(view.operation); return { decision: 'allow' }; } });
  assert.equal(r1.decision, 'allow');
  assert.deepEqual(asked, ['file.write']);
  const closed = createPermissionEngine({ appId: 'a', profile: 'restricted', interactive: false, exists: () => false, realpath: (p) => p });
  const r2 = await closed.evaluate(req, { sessionId: 's', onRequest: () => ({ decision: 'allow' }) });
  assert.equal(r2.decision, 'reject');
});
