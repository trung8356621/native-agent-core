'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { createProviderAuth, mockAuthAdapter, ownedProcesses, AUTH_EVENTS } = require('../../src/auth');
const { createAgent } = require('../..');


async function waitFor(pred, ms = 15000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 25));
  }
}

function setup({ scenario = 'ok', installed = true, version, testedVersions, minVersion, opened = [], ...rest } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nac-authm-'));
  const adapter = mockAuthAdapter({ providerId: 'mock-provider', home: path.join(dir, 'home'), scenario, installed, version, testedVersions, minVersion, delayMs: 150 });
  const auth = createProviderAuth({ adapters: [adapter], runtimeDir: path.join(dir, 'rt'), openExternal: (url) => { opened.push(url); }, ...rest });
  const events = [];
  auth.on('auth', (e) => events.push(e));
  return { auth, events, opened, dir };
}

test('state model: installed is not authenticated; methods are real', async () => {
  const { auth } = setup();
  const h = await auth.getProviderHealth('mock-provider');
  assert.equal(h.installation.status, 'installed');
  assert.equal(h.installation.compatibility, 'tested');
  assert.equal(h.authentication.status, 'unauthenticated');
  assert.equal(h.availability.status, 'unavailable');
  assert.equal(h.availability.reason, 'auth_required');
  const methods = await auth.getAuthMethods('mock-provider');
  assert.deepEqual(methods.map((m) => m.kind), ['browser', 'device_code']);
});

test('device-code login: events, validated URL opened by host, verified account (masked)', async () => {
  const { auth, events, opened } = setup();
  const handle = auth.beginLogin('mock-provider', { methodId: 'device' });
  assert.throws(() => auth.beginLogin('mock-provider', { methodId: 'device' }), (e) => e.code === 'login_in_progress');
  assert.equal((await auth.getAuthStatus('mock-provider')).status, 'authenticating');
  const r = await handle.result;
  assert.equal(r.outcome, 'authenticated');
  assert.equal(r.status.account.display, 'u***@example.test');
  assert.equal(r.status.account.id, undefined, 'full identifier hidden by default');
  const types = events.map((e) => e.type);
  assert.deepEqual(types.filter((t) => t !== 'auth.waiting'), ['auth.started', 'auth.device_code_required', 'auth.authenticated']);
  for (const t of types) assert.ok(AUTH_EVENTS.includes(t));
  const dc = events.find((e) => e.type === 'auth.device_code_required');
  assert.equal(dc.userCode, 'MOCK-1234');
  assert.equal(dc.transient, true);
  assert.deepEqual(opened, ['https://example.test/device?user_code=MOCK-1234']);
  await waitFor(() => ownedProcesses().length === 0);
  assert.equal((await auth.getAuthStatus('mock-provider')).status, 'authenticated');
});

test('browser login without a method picks nothing when several exist', async () => {
  const { auth, events } = setup();
  const r = await auth.beginLogin('mock-provider').result;
  assert.equal(r.outcome, 'method_required');
  assert.equal(events.find((e) => e.type === 'auth.method_required').methods.length, 2);
  const ok = await auth.beginLogin('mock-provider', { methodId: 'browser' }).result;
  assert.equal(ok.outcome, 'authenticated');
  assert.equal(events.find((e) => e.type === 'auth.browser_required').opened, 'host');
});

test('cancel and timeout stop the owned process and report structured events', async () => {
  const { auth, events } = setup({ scenario: 'never' });
  const h = auth.beginLogin('mock-provider', { methodId: 'device' });
  await waitFor(() => events.some((e) => e.type === 'auth.device_code_required'));
  assert.equal(ownedProcesses().length, 1);
  assert.equal(auth.cancelLogin('mock-provider'), true);
  await assert.rejects(h.result, (e) => e.code === 'cancelled');
  assert.ok(events.some((e) => e.type === 'auth.cancelled'));
  const t = auth.beginLogin('mock-provider', { methodId: 'device', timeoutMs: 800 });
  await assert.rejects(t.result, (e) => e.code === 'timeout');
  const failed = events.filter((e) => e.type === 'auth.failed').pop();
  assert.equal(failed.error.code, 'timeout');
  await waitFor(() => ownedProcesses().length === 0);
  // recovery after timeout: a new login is accepted
  const again = auth.beginLogin('mock-provider', { methodId: 'device', timeoutMs: 200 });
  assert.ok(again.id);
  await assert.rejects(again.result, (e) => e.code === 'timeout');
  await waitFor(() => ownedProcesses().length === 0);
});

test('unexpected interactive prompt fails safe; provider failure is reported', async () => {
  const a = setup({ scenario: 'unexpected_prompt' });
  await assert.rejects(a.auth.beginLogin('mock-provider', { methodId: 'device' }).result, (e) => e.code === 'unexpected_prompt');
  const b = setup({ scenario: 'fail' });
  await assert.rejects(b.auth.beginLogin('mock-provider', { methodId: 'device' }).result, (e) => e.code === 'auth_required');
  await waitFor(() => ownedProcesses().length === 0);
});

test('unsafe URL from provider output is never opened', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nac-authu-'));
  const opened = [];
  const adapter = { ...mockAuthAdapter({ providerId: 'mock-provider', home: path.join(dir, 'h'), delayMs: 100 }), allowedHosts: ['only.example.test'] };
  const auth = createProviderAuth({ adapters: [adapter], runtimeDir: dir, openExternal: (u) => opened.push(u) });
  await assert.rejects(auth.beginLogin('mock-provider', { methodId: 'device' }).result, (e) => e.code === 'unsafe_url');
  assert.deepEqual(opened, []);
});

test('logout: global sign-out needs confirmation; application logout never touches it', async () => {
  const { auth } = setup();
  await auth.beginLogin('mock-provider', { methodId: 'device' }).result;
  const app = await auth.logout('mock-provider');
  assert.equal(app.scope, 'application');
  await assert.rejects(auth.logout('mock-provider', { scope: 'global' }), (e) => e.code === 'confirmation_required' && e.details.impact === 'global');
  assert.equal((await auth.refreshAuthStatus('mock-provider')).status, 'authenticated');
  await auth.logout('mock-provider', { scope: 'global', confirmGlobal: true });
  assert.equal((await auth.refreshAuthStatus('mock-provider')).status, 'unauthenticated');
});

test('quota exhaustion is availability, not authentication; expired is its own state', async () => {
  const { auth } = setup({ scenario: 'quota' });
  await auth.beginLogin('mock-provider', { methodId: 'device' }).result;
  const h = await auth.getProviderHealth('mock-provider', { includeUsage: true, refresh: true });
  assert.equal(h.authentication.status, 'authenticated');
  assert.equal(h.availability.status, 'quota_exhausted');
  const hold = setup({ quotaHold: () => ({ reset_at: '2030-01-01T00:00:00.000Z' }) });
  await hold.auth.beginLogin('mock-provider', { methodId: 'device' }).result;
  assert.equal((await hold.auth.getProviderHealth('mock-provider')).availability.source, 'host');
  const exp = setup({ scenario: 'expired' });
  await exp.auth.beginLogin('mock-provider', { methodId: 'device' }).result.catch(() => {});
  assert.equal((await exp.auth.refreshAuthStatus('mock-provider')).status, 'expired');
});

test('missing CLI, unknown and incompatible versions', async () => {
  const miss = setup({ installed: false });
  const h = await miss.auth.getProviderHealth('mock-provider');
  assert.equal(h.installation.status, 'not_installed');
  assert.equal(h.availability.status, 'unavailable');
  assert.equal((await miss.auth.getProviderStates())[0].installation.status, 'not_installed');
  const unknown = setup({ version: 'garbled' });
  assert.equal((await unknown.auth.detectProvider('mock-provider')).status, 'unknown');
  const untested = setup({ version: '9.9.9' });
  assert.equal((await untested.auth.detectProvider('mock-provider')).compatibility, 'untested');
  const old = setup({ version: '0.1.0', minVersion: '1.0.0' });
  assert.equal((await old.auth.detectProvider('mock-provider')).status, 'incompatible');
});

test('models and compatibility matrix never run inference', async () => {
  const { auth } = setup();
  const m = await auth.listModels('mock-provider');
  assert.deepEqual(m.models.map((x) => x.id), ['mock-small', 'mock-large']);
  const matrix = auth.getCompatibilityMatrix();
  assert.equal(matrix[0].providerId, 'mock-provider');
  assert.equal(matrix[0].capabilities.deviceCode, 'verified');
});

test('agent exposes the auth API and builtin adapters without starting processes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nac-autha-'));
  await waitFor(() => ownedProcesses().length === 0);
  const agent = createAgent({ appId: 'auth-test', workspace: dir, authAdapters: [mockAuthAdapter({ providerId: 'mock-provider', home: path.join(dir, 'h') })] });
  assert.equal(ownedProcesses().length, 0, 'creating the agent starts no process');
  const ids = agent.auth.listProviderIds();
  for (const id of ['google-antigravity', 'opencode', 'openai-codex', 'anthropic-claude-code', 'mock-provider']) assert.ok(ids.includes(id), id);
  const seen = [];
  agent.on('auth', (e) => seen.push(e.type));
  await agent.beginLogin('mock-provider', { methodId: 'device' }).result;
  assert.ok(seen.includes('auth.authenticated'));
  const modes = agent.auth.describeExecutionModes('opencode');
  assert.equal(modes.restricted.auth, 'anonymous');
  assert.equal(agent.getCompatibilityMatrix().find((r) => r.providerId === 'anthropic-claude-code').policyBlocked, true);
  await assert.rejects(Promise.resolve().then(() => agent.beginLogin('anthropic-claude-code', {})), (e) => e.code === 'policy_blocked');
  await agent.shutdown();
});
