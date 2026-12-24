'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { DeepSeekHarnessConnection, DeepSeekGateway, detectHarness, patchOverlay, DISABLED_PLUGINS } = require('../src/providers/deepseek-harness');
const { buildBuiltinProviders } = require('../src');

const KEY = 'sk-real-key-of-the-owner';
const sse = (type, o) => `event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`;

async function upstream(t, status = 200) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      seen.push({ key: req.headers['x-api-key'], body: JSON.parse(b) });
      if (status !== 200) { res.writeHead(status); res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse('message_start', { message: { usage: { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 1 } } }));
      res.end(sse('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 25 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, url: `http://127.0.0.1:${server.address().port}` };
}

async function harness(t, { status, refuse = null, reuseTurns = 3 } = {}) {
  const up = await upstream(t, status);
  const settled = [];
  const authorize = async () => {
    if (refuse) throw Object.assign(new Error(refuse), { kind: 'budget_exhausted' });
    let open = true;
    return { apiKey: KEY, settle: (u) => { if (open) settled.push(u); open = false; } };
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-'));
  const conn = new DeepSeekHarnessConnection({
    detected: { exe: process.execPath, cli: 'unused' }, runtimeDir: dir, reuseTurns, clientInfo: { name: 't', version: '0' }, policy: {},
    env: { ...process.env, OTHER_SECRET: 'x' }, gateway: new DeepSeekGateway({ authorize, upstream: up.url }),
  });
  conn.runtimeSpec.args = [path.join(__dirname, 'fixtures', 'fake-harness.js')];
  const events = [];
  conn.on('session-event', (_s, e) => events.push(e));
  t.after(() => conn.stop());
  await conn.start();
  return { conn, up, settled, events, dir };
}
const file = (name, text) => ({ uri: `file:///w/${name}`, text });
const userText = (body) => body.messages.at(-1).content[0].text;

test('tasks of one workspace share a session; known inputs are named, changed ones are sent again', async (t) => {
  const h = await harness(t);
  const a = await h.conn.newSession({ cwd: '/w', mcpServers: [{ type: 'http', name: 'host', url: 'https://x', headers: [{ name: 'Authorization', value: 'secret' }] }] });
  await h.conn.prompt(a.sessionId, 'task 1', { resources: [file('batch.json', 'B1'), file('catalog.json', 'CATALOG')], note: 'NOTE' });
  const b = await h.conn.newSession({ cwd: '/w' });
  assert.equal(b.sessionId, a.sessionId);
  await h.conn.prompt(b.sessionId, 'task 2', { resources: [file('batch.json', 'B2'), file('catalog.json', 'CATALOG')] });
  const [r1, r2] = h.up.seen.map((x) => x.body);
  assert.match(userText(r1), /B1[\s\S]*CATALOG[\s\S]*NOTE[\s\S]*task 1$/);
  assert.equal(r2.messages.length, 3, 'the earlier turn is context');
  assert.match(userText(r2), /New, separate task[\s\S]*name="catalog.json" unchanged="true"[\s\S]*B2[\s\S]*task 2$/);
  assert.ok(!userText(r2).includes('CATALOG'));
  assert.notEqual((await h.conn.newSession({ cwd: '/other' })).sessionId, a.sessionId);
  await h.conn.prompt(a.sessionId, 'task 3');
  assert.notEqual((await h.conn.newSession({ cwd: '/w' })).sessionId, a.sessionId, 'turn limit starts a new session');
  assert.deepEqual(h.settled[0], { input: 100, cached: 40, output: 25, reasoning: 0 });
  assert.equal(h.events.filter((e) => e.type === 'usage.turn')[0].usage.cachedReadTokens, 40);
});

test('the real key stays in the gateway; only listed fields are forwarded and output is capped', async (t) => {
  const h = await harness(t);
  const s = await h.conn.newSession({ cwd: '/w' });
  await h.conn.prompt(s.sessionId, 'x');
  assert.equal(h.up.seen[0].key, KEY);
  assert.deepEqual(Object.keys(h.up.seen[0].body).sort(), ['max_tokens', 'messages', 'model', 'stream']);
  assert.equal(h.up.seen[0].body.max_tokens, 64000);
  assert.equal(h.events.find((e) => e.type === 'message.delta').text, 'OK DEEPSEEK_API_KEY', 'no other secret reaches the process');
  assert.ok(!JSON.stringify(h.conn.runtimeSpec).includes(KEY));
});

test('a request that offers a tool is never sent, and the session is dropped', async (t) => {
  const h = await harness(t);
  const s = await h.conn.newSession({ cwd: '/w' });
  await assert.rejects(h.conn.prompt(s.sessionId, 'TOOL'), (e) => e.kind === 'security_violation');
  assert.equal(h.up.seen.length, 0);
  assert.equal(h.settled.length, 0);
  assert.notEqual((await h.conn.newSession({ cwd: '/w' })).sessionId, s.sessionId);
});

test('the host budget and the provider refusals are reported as they are', async (t) => {
  const over = await harness(t, { refuse: 'limit reached' });
  await assert.rejects(over.conn.prompt((await over.conn.newSession({ cwd: '/w' })).sessionId, 'x'), (e) => e.kind === 'budget_exhausted' && /limit reached/.test(e.message));
  assert.equal(over.up.seen.length, 0);
  const auth = await harness(t, { status: 401 });
  await assert.rejects(auth.conn.prompt((await auth.conn.newSession({ cwd: '/w' })).sessionId, 'x'), (e) => e.kind === 'auth_required');
  assert.deepEqual(auth.settled, [false], 'a refused request is free');
});

test('the gateway answers only its own token', async (t) => {
  const g = new DeepSeekGateway({ authorize: async () => { throw new Error('must not be reached'); } });
  t.after(() => g.stop());
  const url = await g.start();
  assert.equal((await fetch(`${url}/v1/messages`, { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await fetch(`${url}/v1/files`, { method: 'POST', headers: { 'x-api-key': g.token }, body: '{}' })).status, 404);
});

test('usage reported before the client hangs up is booked as it is, once; without usage the worst case stays', async (t) => {
  const http = require('node:http');
  let withUsage = true;
  const up = http.createServer((_q, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":40,"output_tokens":1}}}\n\n');
    if (withUsage) res.write('data: {"type":"message_delta","usage":{"output_tokens":25}}\n\n');
    // never ended: the client leaves first
  });
  await new Promise((r) => { up.listen(0, '127.0.0.1', r); });
  const settled = [];
  const used = [];
  const g = new DeepSeekGateway({
    upstream: `http://127.0.0.1:${up.address().port}`, onUsage: (u) => used.push(u),
    authorize: async () => { let open = true; return { apiKey: 'k', settle: (u) => { if (open) { open = false; settled.push(u); } } }; },
  });
  t.after(() => { g.stop(); up.closeAllConnections(); up.close(); });
  const url = await g.start();
  const leave = async (marker) => {
    const ctl = new AbortController();
    const res = await fetch(`${url}/v1/messages`, { method: 'POST', signal: ctl.signal, headers: { 'x-api-key': g.token }, body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'x' }] }) });
    const reader = res.body.getReader();
    let text = '';
    while (!text.includes(marker)) text += Buffer.from((await reader.read()).value).toString();
    const n = settled.length;
    ctl.abort();
    for (let i = 0; i < 100 && settled.length === n; i += 1) await new Promise((r) => { setTimeout(r, 20); });
  };
  await leave('message_delta');
  withUsage = false;
  await leave('message_start');
  assert.deepEqual(settled, [{ input: 100, cached: 40, output: 25, reasoning: 0 }, null]);
  assert.equal(used.length, 1);
});

test('listed only with a spending gate, experimental, and off until the user accepts the risk', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-l-'));
  const find = (o) => buildBuiltinProviders({ runtimeDir, ...o }).find((p) => p.id === 'deepseek-harness');
  assert.equal(find({}), undefined);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-i-'));
  fs.mkdirSync(path.join(dir, 'resources'));
  fs.writeFileSync(path.join(dir, 'DeepSeek Harness.exe'), '');
  fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), '');
  const deepseekHarness = { authorize: async () => ({}) };
  const blocked = await find({ deepseekHarness, settings: () => ({ deepseekHarnessDir: dir }) }).availability();
  assert.deepEqual([blocked.status, blocked.optIn], ['security_blocked', true]);
  const riskAcceptance = { 'deepseek-harness': { findingId: blocked.findingId, at: 'now' } };
  assert.equal((await find({ deepseekHarness, settings: () => ({ deepseekHarnessDir: dir, riskAcceptance }) }).availability()).status, 'installed');
  assert.equal((await detectHarness({ configuredDir: path.join(dir, 'none') })).available, false);
});

test('detection reads the install folder from the uninstall entry; the overlay disables every listed plugin', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r-'));
  fs.mkdirSync(path.join(dir, 'resources'));
  fs.writeFileSync(path.join(dir, 'DeepSeek Harness.exe'), '');
  fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), '');
  const run = (_f, args, _o, cb) => cb(null, args.includes('/s') ? 'HKEY_CURRENT_USER\\Software\\X\\abc\r\n    DisplayName    REG_SZ    DeepSeek Harness\r\n' : `    DisplayVersion    REG_SZ    0.3.0-rc.5\r\n    InstallLocation    REG_SZ    ${dir}\r\n`);
  const d = await detectHarness({ platform: 'win32', run });
  assert.deepEqual([d.available, d.version, path.dirname(d.exe)], [true, '0.3.0-rc.5', dir]);
  for (const id of DISABLED_PLUGINS) assert.ok(patchOverlay().includes(`- id: ${id}\n  disabled: true\n`));
});

test('a lookup that times out on a busy machine keeps the folder already found; a real answer replaces it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-busy-'));
  fs.mkdirSync(path.join(dir, 'resources'));
  for (const f of ['DeepSeek Harness.exe', 'resources/app.asar']) fs.writeFileSync(path.join(dir, f), '');
  const found = (_f, args, _o, cb) => cb(null, args.includes('/s') ? 'HKEY_CURRENT_USER\\Software\\X\\dsh\r\n' : `    InstallLocation    REG_SZ    ${dir}\r\n    DisplayVersion    REG_SZ    0.4.0\r\n`);
  const busy = (_f, _a, _o, cb) => cb(Object.assign(new Error('timeout'), { killed: true }), '');
  const gone = (_f, _a, _o, cb) => cb(Object.assign(new Error('exit 1'), { code: 1, killed: false }), '');
  const at = (run) => detectHarness({ platform: 'win32', run });
  assert.equal((await at(gone)).available, false);
  assert.equal((await at(busy)).available, false, 'never seen: a timeout proves nothing');
  assert.equal((await at(found)).available, true);
  const kept = await at(busy);
  assert.equal(kept.available, true);
  assert.equal(kept.version, '0.4.0');
  assert.equal((await at(gone)).available, false, 'uninstalled');
  assert.equal((await at(busy)).available, false);
  fs.rmSync(dir, { recursive: true, force: true });
});
