'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  createAgent, createMemoryStorage, McpRegistry, permission, AcpConnection, buildBuiltinProviders,
} = require('../src/index');

const FAKE = path.join(__dirname, 'fixtures', 'fake-acp-agent.js');

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeProvider(id, env = {}) {
  return {
    id,
    kind: 'acp',
    label: id,
    capabilities: { streaming: true, cancellation: true, sessionResume: true, toolCalls: true, mcp: true, mcpTransports: ['http'], files: false, images: false },
    async detect() { return { available: true }; },
    async availability() { return { status: 'available' }; },
    connect(_detected, policy) {
      return new AcpConnection({
        clientInfo: { name: 'test', version: '0' },
        policy,
        spawn: () => spawn(process.execPath, [FAKE], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] }),
      });
    },
  };
}

function agent(extra = {}) {
  const dir = tmp('nac-');
  return createAgent({
    appId: extra.appId || 'demo',
    workspace: dir,
    runtimeDir: path.join(dir, 'runtime'),
    includeBuiltinProviders: false,
    providers: extra.providers || [fakeProvider('fake')],
    provider: 'fake',
    permissionPolicy: extra.permissionPolicy || { allowedTools: ['demo.echo'], serverNames: ['demo'], autoAllowTools: true },
    mcpServers: extra.mcpServers || [],
    storage: extra.storage,
    ...extra,
  });
}

test('register provider and reject unknown provider', async () => {
  const runtime = agent();
  const listed = await runtime.listProviders();
  assert.equal(listed[0].id, 'fake');
  await assert.rejects(runtime.createSession({ providerId: 'missing' }), (err) => err.kind === 'unsupported');
  await runtime.shutdown();
});

test('provider unavailable and missing credential', async () => {
  const runtime = createAgent({
    appId: 'demo',
    workspace: tmp('nac-'),
    includeBuiltinProviders: false,
    providers: [{
      id: 'needs-key', kind: 'api', label: 'Needs key',
      async availability() { return { status: 'auth_required', reason: 'missing credential' }; },
      connect() { throw new Error('should not connect'); },
    }],
  });
  await assert.rejects(runtime.createSession({ providerId: 'needs-key' }), (err) => err.kind === 'auth_required');
  await runtime.shutdown();
});

test('builtin registry keeps claude policy blocked and does not invent providers', async () => {
  const providers = buildBuiltinProviders({ runtimeDir: tmp('nac-rt-'), settings: () => ({}) });
  const ids = providers.map((p) => p.id);
  assert.deepEqual(ids, ['fosta', 'google-antigravity', 'anthropic-claude-code', 'openai-codex', 'opencode']);
  const claude = providers.find((p) => p.id === 'anthropic-claude-code');
  const availability = await claude.availability();
  assert.equal(availability.status, 'policy_blocked');
  const fosta = providers.find((p) => p.id === 'fosta');
  assert.equal((await fosta.availability()).status, 'auth_required');
  assert.equal(fosta.capabilities.mcp, false);
});

test('session create, stream, resume, close and unsupported model', async () => {
  const runtime = agent();
  const session = await runtime.createSession();
  assert.equal(session.state, 'ready');
  const events = [];
  const result = await session.run({ prompt: 'hello', onEvent: (e) => events.push(e.type) });
  assert.equal(result.status, 'completed');
  assert.match(result.text, /Hello turn-1/);
  assert.ok(events.includes('message.delta'));
  assert.ok(events.includes('turn.completed'));
  await assert.rejects(session.run({ prompt: 'again', model: 'no-such-model' }), (err) => err.kind === 'unsupported');
  const resumeId = session.providerSessionId;
  await session.close();
  const resumed = await runtime.createSession({ resumeSessionId: resumeId });
  const second = await resumed.run({ prompt: 'again' });
  assert.match(second.text, /turn-2/);
  await resumed.close();
  await runtime.shutdown();
});

test('double submit and cancellation while streaming', async () => {
  const runtime = agent({ providers: [fakeProvider('fake', { FAKE_DELAY_MS: '400' })] });
  const session = await runtime.createSession();
  const first = session.run({ prompt: 'slow' });
  await new Promise((r) => setTimeout(r, 40));
  await assert.rejects(session.run({ prompt: 'second' }), (err) => err.kind === 'busy');
  assert.equal(session.cancel(), true);
  const result = await first;
  assert.equal(result.status, 'cancelled');
  await session.close();
  await runtime.shutdown();
});

test('provider crash and timeout', async () => {
  const crashing = agent({ providers: [fakeProvider('fake', { FAKE_CRASH: '1' })] });
  const session = await crashing.createSession();
  await assert.rejects(session.run({ prompt: 'crash' }), (err) => err.kind === 'offline' || err.kind === 'provider_error');
  await crashing.shutdown();

  const hanging = agent({ providers: [fakeProvider('fake', { FAKE_HANG: '1' })] });
  const hung = await hanging.createSession();
  await assert.rejects(hung.run({ prompt: 'hang', timeoutMs: 200 }), (err) => err.kind === 'timeout');
  await hanging.shutdown();
});

test('concurrent sessions stay isolated', async () => {
  const runtime = agent();
  const a = await runtime.createSession();
  const b = await runtime.createSession();
  assert.notEqual(a.providerSessionId, b.providerSessionId);
  const [ra, rb] = await Promise.all([a.run({ prompt: 'a' }), b.run({ prompt: 'b' })]);
  assert.equal(ra.status, 'completed');
  assert.equal(rb.status, 'completed');
  await runtime.shutdown();
});

test('MCP registration, unsupported transport, allow, deny, ask, timeout', async () => {
  const registry = new McpRegistry({ allowedTransports: ['http'] });
  registry.register({ type: 'http', name: 'demo', url: 'https://example.test/mcp', headers: [{ name: 'Authorization', value: 'Bearer secret-token' }] });
  assert.equal(registry.describe('demo').headers[0].value, '[redacted]');
  assert.throws(() => registry.register({ type: 'stdio', name: 'local', command: 'tool' }), (err) => err.kind === 'unsupported');
  assert.throws(() => registry.register({ type: 'websocket', name: 'bad' }), (err) => err.kind === 'unsupported');

  const denied = permission.decidePermission({
    toolCall: { title: 'run_command', kind: 'execute' },
    options: [{ optionId: 'r', kind: 'reject_once' }],
  }, { allowedTools: ['demo.echo'], autoAllowTools: true });
  assert.equal(denied.decision, 'reject');

  const allowed = permission.decidePermission({
    toolCall: { title: 'demo.echo' },
    options: [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }],
  }, { allowedTools: ['demo.echo'], autoAllowTools: true });
  assert.equal(allowed.decision, 'allow');

  const runtime = agent({
    permissionPolicy: { allowedTools: ['demo.echo'], autoAllowTools: false, permissionTimeoutMs: 80 },
  });
  const session = await runtime.createSession();
  const events = [];
  const result = await session.run({ prompt: 'ask-tool', onEvent: (event) => events.push(event) });
  assert.ok(events.some((event) => event.type === 'permission.request' || event.sourceType === 'approval.required' || (event.event && event.event.by === 'timeout')));
  assert.match(result.text, /permission:/);
  await runtime.shutdown();
});

test('explicit permission request can be answered', async () => {
  const runtime = agent({ permissionPolicy: { allowedTools: ['demo.echo'], autoAllowTools: false } });
  const session = await runtime.createSession();
  let requestKey = null;
  const pending = session.run({
    prompt: 'ask-tool',
    onEvent: (event) => {
      if (event.type === 'permission.request') requestKey = event.event.requestKey;
    },
  });
  for (let i = 0; i < 50 && !requestKey; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(requestKey);
  assert.equal(session.resolvePermission(requestKey, true), true);
  const result = await pending;
  assert.match(result.text, /permission:selected/);
  await runtime.shutdown();
});

test('storage and workspace isolation, secret redaction, no paid fallback', async () => {
  const a = createMemoryStorage('alpha');
  const b = createMemoryStorage('beta');
  a.credentials.set('fosta', 'alpha-secret');
  assert.equal(b.credentials.get('fosta'), null);
  assert.throws(() => createMemoryStorage('NO'), (err) => err.kind === 'unsupported');
  const dirA = tmp('ws-a-');
  const dirB = tmp('ws-b-');
  const runtimeA = agent({ appId: 'alpha', workspace: dirA, storage: a });
  const runtimeB = agent({ appId: 'beta', workspace: dirB, storage: b });
  assert.notEqual(runtimeA.workspace, runtimeB.workspace);
  const { defaultRedact } = require('../src/storage/memory');
  assert.match(defaultRedact('Authorization: Bearer abc.def'), /redacted/);
  const providers = buildBuiltinProviders({ runtimeDir: tmp('nac-bill-'), settings: () => ({}) });
  const opencode = providers.find((p) => p.id === 'opencode');
  assert.equal(opencode.freeOnlyDefault, true);
  assert.match(opencode.billing, /không tự fallback trả phí/);
  await runtimeA.shutdown();
  await runtimeB.shutdown();
});

test('node-only runtime does not import electron and listeners are cleaned up', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'agent.js'), 'utf8');
  assert.equal(source.includes('electron'), false);
  const runtime = agent();
  const before = runtime.listenerCount('event');
  const session = await runtime.createSession();
  await session.run({ prompt: 'hello' });
  await session.close();
  assert.equal(session.listenerCount('event'), 0);
  assert.equal(runtime.listenerCount('event'), before);
  await runtime.shutdown();
});

test('stdio MCP is rejected by the default HTTP-only runtime', async () => {
  assert.throws(() => agent({ mcpServers: [{ type: 'stdio', name: 'local', command: 'x' }] }), (err) => err.kind === 'unsupported');
});

test('environment filter drops provider keys and optional host names', () => {
  const { filteredEnv } = require('../src/runtime/env');
  const env = filteredEnv({
    PATH: 'keep',
    OPENAI_API_KEY: 'drop',
    HOST_APP_KEY: 'drop-too',
  }, ['HOST_APP_KEY']);
  assert.equal(env.PATH, 'keep');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.HOST_APP_KEY, undefined);
});
