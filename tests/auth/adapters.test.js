'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { createProviderAuth, opencodeAuthAdapter, codexAuthAdapter, antigravityAuthAdapter } = require('../../src/auth');

/**
 * Fake hidden runner: replays output captured from the real CLIs during the Phase A audit
 * (OpenCode 2.5.1, Codex 0.178.0, agy 1.6.0). Codes and URLs are synthetic.
 */
function fakeRunner(script) {
  const calls = [];
  const run = (opts) => {
    calls.push(opts.args.join(' '));
    const s = script(opts.args) || { code: 0, lines: [] };
    let cancelled = false;
    const done = (async () => {
      const lines = [];
      for (const line of s.lines || []) {
        await new Promise((r) => setTimeout(r, 5));
        if (cancelled) return { code: null, lines, outcome: 'cancelled' };
        lines.push(line);
        if (opts.onLine) {
          try { opts.onLine(line, 'out'); } catch (err) { return { code: null, lines, outcome: 'failed', error: err }; }
        }
      }
      if (s.hang) { await new Promise((r) => { const t = setInterval(() => { if (cancelled) { clearInterval(t); r(); } }, 10); }); return { code: null, lines, outcome: 'cancelled' }; }
      return { code: s.code, lines, outcome: 'exited' };
    })();
    return { pid: 1, done, cancel() { cancelled = true; } };
  };
  return { run, calls };
}

function manager(adapter, runner, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nac-adp-'));
  const opened = [];
  const auth = createProviderAuth({ adapters: [adapter], runtimeDir: dir, openExternal: (u) => opened.push(u), ...extra });
  const origCtx = auth.ctx.bind(auth);
  auth.ctx = (id, more = {}) => ({ ...origCtx(id, more), run: (o) => runner.run(o).done, runHidden: runner.run });
  const events = [];
  auth.on('auth', (e) => events.push(e));
  return { auth, opened, events, dir };
}

const settings = () => ({ opencodePath: process.execPath, agyPath: process.execPath, codexPath: process.execPath });

test('OpenCode: anonymous status, hidden device flow with explicit arguments', async () => {
  let signedIn = false;
  const runner = fakeRunner((args) => {
    if (args[0] === 'auth' && args[1] === 'list') {
      return { code: 0, lines: [JSON.stringify(signedIn ? [{ id: 'opencode', name: 'OpenCode', connections: [{ type: 'credential', id: 'cred_abc123', label: 'dev@example.test', method: 'oauth' }] }] : [])] };
    }
    if (args[0] === 'auth' && args[1] === 'login') {
      signedIn = true;
      return { code: 0, lines: ['T  Connect an integration', '|', 'o  Authorization started', '|', '•  Enter code: QWER-TY12', '|', '•  https://opencode.ai/console/device?user_code=QWER-TY12&client_id=opencode-cli', '|', 'o  Waiting for authorization...'] };
    }
    return { code: 1, lines: [] };
  });
  const { auth, events, opened } = manager(opencodeAuthAdapter({ settings }), runner);
  const before = await auth.getAuthStatus('opencode');
  assert.equal(before.status, 'unauthenticated');
  assert.equal(before.required, false, 'free models work without an account');
  const r = await auth.beginLogin('opencode', { methodId: 'device' }).result;
  assert.equal(r.outcome, 'authenticated');
  assert.ok(runner.calls.includes('auth login opencode --method device --standalone'));
  assert.ok(!runner.calls.some((c) => c === 'auth login' || c === 'auth login opencode'), 'never the interactive picker');
  assert.equal(events.find((e) => e.type === 'auth.device_code_required').userCode, 'QWER-TY12');
  assert.equal(opened.length, 1);
  assert.equal(r.status.account.display, 'd***@example.test');
  assert.equal(r.status.accounts[0].credentialId, 'cred_abc123');
  await assert.rejects(auth.switchAccount('opencode', 'cred_abc123'), (e) => e.code === 'confirmation_required');
});

test('OpenCode: a changed flow (new menu) stops instead of answering', async () => {
  const runner = fakeRunner((args) => {
    if (args[1] === 'list') return { code: 0, lines: ['[]'] };
    return { code: 0, hang: true, lines: ['T  Connect an integration', '◇  Choose an account type:', '│  1. Personal', '│  2. Team'] };
  });
  const { auth } = manager(opencodeAuthAdapter({ settings }), runner);
  await assert.rejects(auth.beginLogin('opencode', { methodId: 'device' }).result, (e) => e.code === 'unexpected_prompt');
});

test('Codex: application-scoped device flow, numbered instructions are known lines', async () => {
  let ok = false;
  const runner = fakeRunner((args) => {
    if (args.join(' ') === 'login status') return ok ? { code: 0, lines: ['Logged in using ChatGPT'] } : { code: 1, lines: ['Not logged in'] };
    if (args.join(' ') === 'login --device-auth') {
      ok = true;
      return { code: 0, lines: ['Welcome to Codex [v0.178.0]', 'Follow these steps to sign in with ChatGPT using device code authorization:', '1. Open this link in your browser and sign in to your account', '   https://auth.openai.com/codex/device', '2. Enter this one-time code (expires in 15 minutes)', '   ABCD-EFGH1', 'Successfully logged in'] };
    }
    if (args[0] === 'logout') { ok = false; return { code: 0, lines: [] }; }
    return { code: 1, lines: [] };
  });
  const adapter = codexAuthAdapter({ settings, resolveNative: () => null });
  const { auth, events } = manager(adapter, runner);
  assert.equal((await auth.getAuthStatus('openai-codex')).scope, 'application');
  const r = await auth.beginLogin('openai-codex', { methodId: 'chatgpt-device' }).result;
  assert.equal(r.status.method, 'chatgpt');
  assert.equal(events.find((e) => e.type === 'auth.device_code_required').verificationUri, 'https://auth.openai.com/codex/device');
  const out = await auth.logout('openai-codex', { scope: 'global' }); // app-owned profile: no confirmation needed
  assert.equal(out.scope, 'application');
});

test('Antigravity: status, quota and models parsed from real output; login uses ACP oauth-personal', async () => {
  let signedIn = true;
  const runner = fakeRunner((args) => {
    const a = args.join(' ');
    if (a === 'login --status') return signedIn ? { code: 0, lines: ['Signed in as person@example.test (Google OAuth).'] } : { code: 1, lines: ['Not signed in.'] };
    if (a === 'usage --json') return { code: 0, lines: [JSON.stringify({ status: 'SUCCESS', num_turns: 0, command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0, reset_time: '2030-01-01T00:00:00Z' }] }] } } })] };
    if (a === 'models') return { code: 0, lines: ['Fetching available models...', 'gemini-4-neon-high\tGemini 4 Neon (High)', 'gemini-4-neon-low\tGemini 4 Neon (Low)'] };
    return { code: 1, lines: [] };
  });
  const authCalls = [];
  const connectAcp = (runtime) => {
    const c = new EventEmitter();
    c.start = async () => ({ authMethods: [{ id: 'oauth-personal' }, { id: 'gemini-api-key' }] });
    c.authenticate = async (id) => { authCalls.push({ id, args: runtime.args }); signedIn = true; };
    c.stop = () => {};
    return c;
  };
  const { auth, events } = manager(antigravityAuthAdapter({ settings }), runner, { connectAcp });
  const s = await auth.getAuthStatus('google-antigravity');
  assert.equal(s.status, 'authenticated');
  assert.equal(s.account.display, 'p***@example.test');
  assert.equal(s.scope, 'global');
  const h = await auth.getProviderHealth('google-antigravity', { includeUsage: true });
  assert.equal(h.availability.status, 'quota_exhausted', 'exhausted quota with a valid sign-in');
  assert.equal(h.authentication.status, 'authenticated');
  assert.deepEqual((await auth.listModels('google-antigravity')).models.map((m) => m.id), ['gemini-4-neon-high', 'gemini-4-neon-low']);
  const methods = await auth.getAuthMethods('google-antigravity');
  assert.deepEqual(methods.map((m) => m.id), ['existing-session', 'google']);
  assert.ok(!methods.some((m) => /api/i.test(m.id)), 'API-key methods are never offered');
  signedIn = false;
  await auth.refreshAuthStatus('google-antigravity');
  const r = await auth.beginLogin('google-antigravity', { methodId: 'google' }).result;
  assert.equal(r.outcome, 'authenticated');
  assert.equal(authCalls[0].id, 'oauth-personal');
  assert.ok(authCalls[0].args.includes('--gemini-dir'), 'dedicated agy folder, personal config not loaded');
  assert.ok(!authCalls[0].args.includes('--dangerously-skip-permissions'));
  assert.equal(events.find((e) => e.type === 'auth.browser_required').opened, 'provider');
  await assert.rejects(auth.logout('google-antigravity', { scope: 'global' }), (e) => e.code === 'confirmation_required');
});

test('Antigravity: missing oauth-personal is a changed flow, not a guess', async () => {
  const runner = fakeRunner(() => ({ code: 1, lines: ['Not signed in.'] }));
  const connectAcp = () => { const c = new EventEmitter(); c.start = async () => ({ authMethods: [{ id: 'gemini-api-key' }] }); c.authenticate = async () => { throw new Error('must not be called'); }; c.stop = () => {}; return c; };
  const { auth } = manager(antigravityAuthAdapter({ settings }), runner, { connectAcp });
  await assert.rejects(auth.beginLogin('google-antigravity', { methodId: 'google' }).result, (e) => e.code === 'unexpected_prompt');
});
