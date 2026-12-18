'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {
  validateAuthUrl, redactAuthText, maskAccount, runHidden, ownedProcesses, looksLikePrompt,
  errorInfo, NativeAgentError, resolveProviderPreference, createProviderPreferences, parseAgyUsage,
} = require('../../src/auth');
const { parseStructuredOutput } = require('../../src/output/structured');
const { cleanLine } = require('../../src/auth/adapters/opencode');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nac-auth-'));


async function waitFor(pred, ms = 15000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('auth URL policy: https + provider allowlist only', () => {
  const hosts = ['opencode.ai', '.opencode.ai'];
  assert.equal(validateAuthUrl('https://opencode.ai/console/device?user_code=AB12', { allowedHosts: hosts }).ok, true);
  assert.equal(validateAuthUrl('https://eu.opencode.ai/x', { allowedHosts: hosts }).ok, true);
  for (const [url, reason] of [
    ['http://opencode.ai/x', 'protocol_not_https'],
    ['https://opencode.ai.evil.test/x', 'host_not_allowed'],
    ['https://evil.test/?r=https://opencode.ai', 'host_not_allowed'],
    ['https://user:pw@opencode.ai/', 'embedded_credentials'],
    ['https://127.0.0.1/', 'ip_literal'],
    ['https://opencode.ai:8443/', 'unexpected_port'],
    ['javascript:alert(1)', 'protocol_not_https'],
    ['file:///C:/x', 'protocol_not_https'],
    ['https://opencode.ai/\nx', 'control_characters'],
  ]) {
    const r = validateAuthUrl(url, { allowedHosts: hosts });
    assert.equal(r.ok, false, url);
    assert.equal(r.reason, reason, url);
  }
  assert.equal(validateAuthUrl('https://opencode.ai/', {}).ok, false, 'empty allowlist allows nothing');
});

test('redaction removes codes, query secrets and e-mails', () => {
  const out = redactAuthText('Enter code: ABCD-EFGH1 visit https://auth.openai.com/x?code=secret&state=s1 for jane@example.com token=abc');
  assert.doesNotMatch(out, /ABCD-EFGH1|secret|s1\b|jane@example\.com|token=abc/);
  assert.equal(maskAccount('jane.doe@example.com'), 'j***@example.com');
});

test('prompt detection catches numbered menus and questions', () => {
  assert.equal(looksLikePrompt('1. Use an API key'), true);
  assert.equal(looksLikePrompt('Select an option:'), true);
  assert.equal(looksLikePrompt('Continue? (y/n)'), true);
  assert.equal(looksLikePrompt('Waiting for authorization...'), false);
  assert.equal(cleanLine('•  Enter code: AB12'), 'Enter code: AB12');
  assert.equal(cleanLine('T  Connect an integration'), 'Connect an integration');
  assert.equal(cleanLine('o  Waiting for authorization...'), 'Waiting for authorization...');
});

test('hidden runner: no shell scripts, timeout and cancel kill the owned process', async () => {
  assert.throws(() => runHidden({ command: 'node', args: [] }), (e) => e.code === 'invalid_provider_config');
  assert.throws(() => runHidden({ command: 'C:\\x\\tool.cmd' }), (e) => e.code === 'invalid_provider_config');
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  const slow = runHidden({ command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], env, timeoutMs: 300 });
  assert.ok(ownedProcesses().some((p) => p.pid === slow.pid));
  const r = await slow.done;
  assert.equal(r.outcome, 'timeout');
  const ac = new AbortController();
  // Abort once the child has spoken (slow CI runners need more than a fixed delay to start Node).
  const c = runHidden({ command: process.execPath, args: ['-e', 'console.log("hi");setInterval(()=>{},1000)'], env, signal: ac.signal, timeoutMs: 0, onLine: () => ac.abort() });
  const rc = await c.done;
  assert.equal(rc.outcome, 'cancelled');
  assert.deepEqual(rc.lines, ['hi']);
  await waitFor(() => ownedProcesses().length === 0);
});

test('errors: stable codes, legacy kinds, redacted info', () => {
  const e = new NativeAgentError('quota_exhausted', 'Out of quota token=abc');
  const info = errorInfo(e);
  assert.equal(info.code, 'quota_exhausted');
  assert.equal(info.kind, 'quota_exhausted');
  assert.equal(info.action, 'wait_or_choose_other_provider');
  assert.doesNotMatch(info.message, /abc/);
  const legacy = Object.assign(new Error('x'), { kind: 'provider_quota_exhausted' });
  assert.equal(errorInfo(legacy).code, 'quota_exhausted');
  assert.equal(errorInfo(Object.assign(new Error('x'), { kind: 'timeout' })).retryable, true);
  assert.equal(JSON.parse(JSON.stringify(e)).code, 'quota_exhausted');
});

test('agy usage parsing: an exhausted group is quota, not logout', () => {
  const u = parseAgyUsage({ command: { data: { groups: [
    { name: 'Gemini', buckets: [{ id: 'w', name: 'Weekly', window: 'weekly', remaining_fraction: 0.4, reset_time: '2030-01-01T00:00:00Z' }] },
    { name: 'Third party', buckets: [{ id: 'w3', name: 'Weekly', window: 'weekly', remaining_fraction: 0, reset_time: '2030-01-02T00:00:00Z' }] },
  ] } } });
  assert.equal(u.availability, 'available');
  assert.equal(u.groups[1].availability, 'quota_exhausted');
  assert.equal(u.groups[1].resetAt, '2030-01-02T00:00:00.000Z');
  const none = parseAgyUsage({ command: { data: { groups: [{ name: 'G', buckets: [{ id: 'a', remaining_fraction: 0 }] }] } } });
  assert.equal(none.availability, 'quota_exhausted');
});

test('provider selection: explicit, no silent fallback, opt-in candidates', () => {
  const ok = (id) => ({ providerId: id, installation: { status: 'installed' }, authentication: { status: 'authenticated' }, availability: { status: 'unknown' }, security: { status: 'verified' } });
  const quota = (id) => ({ ...ok(id), availability: { status: 'quota_exhausted', reason: 'provider_usage' } });
  const states = [quota('a'), ok('b')];
  assert.throws(() => resolveProviderPreference({ request: { providerId: 'a' }, states }), (e) => e.code === 'quota_exhausted');
  const r = resolveProviderPreference({ request: { providerId: 'a', candidates: ['b'], allowFallback: true }, states });
  assert.equal(r.providerId, 'b');
  assert.equal(r.fallback, true);
  assert.equal(r.skipped[0].code, 'quota_exhausted');
  const anon = { providerId: 'oc', installation: { status: 'installed' }, authentication: { status: 'unauthenticated', required: false }, availability: { status: 'unknown' }, security: { status: 'restricted' } };
  assert.equal(resolveProviderPreference({ preferences: { defaultProvider: 'oc', models: { oc: 'm1' } }, states: [anon] }).model, 'm1');
  assert.throws(() => resolveProviderPreference({ states }), (e) => e.code === 'provider_unavailable');
});

test('provider preferences are stored through the host store', async () => {
  let saved = null;
  const prefs = createProviderPreferences({ get: () => saved, set: (v) => { saved = v; } });
  await prefs.setDefaultProvider('opencode');
  await prefs.setDefaultModel('opencode', 'opencode/big-pickle');
  await prefs.recordSuccess('opencode', 'opencode/big-pickle');
  assert.equal(saved.defaultProvider, 'opencode');
  assert.equal(saved.models.opencode, 'opencode/big-pickle');
  await assert.rejects(prefs.setDefaultProvider('../x'), (e) => e.code === 'invalid_config');
});

test('structured output: fenced JSON, schema issues are machine-readable', () => {
  const schema = { type: 'object', required: ['items'], additionalProperties: false, properties: { items: { type: 'array', items: { type: 'string' }, maxItems: 3 } } };
  assert.deepEqual(parseStructuredOutput('Here:\n```json\n{"items":["a"]}\n```', { schema }).value, { items: ['a'] });
  assert.throws(() => parseStructuredOutput('{"items":[1],"x":2}', { schema }), (e) => e.code === 'invalid_structured_output' && e.details.issues.length === 2);
  assert.throws(() => parseStructuredOutput('no json here'), (e) => e.code === 'invalid_structured_output');
  void tmp;
});
