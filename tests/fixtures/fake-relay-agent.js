'use strict';

/**
 * Fake ACP agent for the durable-session tests. Not a model, no network. Sessions live in FAKE_STATE (JSON file),
 * so an id is known after a restart only when it was really created. Every request is appended to FAKE_LOG.
 * Env: FAKE_NO_MODES=1, FAKE_MODE_STUCK=1 (ignores mode changes), FAKE_NO_IDS=1 (no message ids).
 */
const fs = require('node:fs');
const readline = require('node:readline');

const file = process.env.FAKE_STATE;
const load = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
const save = (s) => fs.writeFileSync(file, JSON.stringify(s));
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
const waiting = new Map();
const cancelled = new Set();
let seq = 5000;

const MODES = ['read-only', 'workspace-write', 'agent', 'agent-full-access'];
const options = (mode) => (process.env.FAKE_NO_MODES === '1' ? [] : [{
  id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: MODES.map((value) => ({ value, name: value })),
}]);

function say(sessionId, text, messageId) {
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, ...(process.env.FAKE_NO_IDS === '1' ? {} : { messageId }) });
}

function ask(sessionId, toolCall) {
  const id = seq++;
  send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId, toolCall, options: [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] } });
  return new Promise((resolve) => waiting.set(id, (r) => resolve(r && r.outcome && r.outcome.optionId === 'allow')));
}

async function prompt(sessionId, text) {
  const s = load()[sessionId];
  if (text.includes('CRASH')) process.exit(3);
  if (text.includes('HANG')) {
    while (!cancelled.has(sessionId)) await new Promise((r) => setTimeout(r, 10));
    return 'cancelled';
  }
  if (text.includes('MODE_DRIFT')) {
    update(sessionId, { sessionUpdate: 'config_option_update', configOptions: options('agent-full-access') });
    while (!cancelled.has(sessionId)) await new Promise((r) => setTimeout(r, 10));
    return 'cancelled';
  }
  if (text.includes('EDIT')) {
    say(sessionId, 'I will edit a file. ', 'm1');
    const path = `${s.cwd}/a.txt`;
    // Codex shape: the diff is announced with the call; the permission request carries only the path.
    if (!text.includes('NO_DIFF')) {
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit a.txt', kind: 'edit', status: 'pending', locations: [{ path }],
        content: [{ type: 'diff', path, oldText: 'old\n', newText: text.includes('BIG') ? 'x'.repeat(1500000) : 'new\n', _meta: { kind: 'update' } }] });
    }
    const ok = await ask(sessionId, { toolCallId: 'e1', kind: 'edit', status: 'pending', locations: [{ path }] });
    if (ok) fs.writeFileSync(path, 'new\n');
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: ok ? 'completed' : 'failed' });
    if (!ok) return 'cancelled';
    say(sessionId, 'Edited.', 'm2');
    return 'end_turn';
  }
  if (text.includes('COMMAND')) {
    const ok = await ask(sessionId, { toolCallId: 'c1', title: 'Run', kind: 'execute', status: 'pending', rawInput: { command: 'npm test && echo done', cwd: s.cwd, api_token: 'SECRET-VALUE' } });
    say(sessionId, ok ? 'ran' : 'refused', 'm1');
    return 'end_turn';
  }
  if (text.includes('ENDS_WITH_TOOL')) {
    say(sessionId, 'working', 'm1');
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'x', kind: 'read', status: 'completed' });
    return 'end_turn';
  }
  if (text.includes('MAX')) { say(sessionId, 'cut', 'm1'); return 'max_tokens'; }
  say(sessionId, `cwd=${s.cwd} mode=${s.mode} turns=${s.turns}`, 'm1');
  return 'end_turn';
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) { const f = waiting.get(msg.id); waiting.delete(msg.id); if (f) f(msg.result); return; }
  const { id, method, params } = msg;
  if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, `${method}\n`);
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  const fail = (message) => send({ jsonrpc: '2.0', id, error: { code: -32603, message } });
  const state = load();
  if (method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } }, authMethods: [], agentInfo: { name: 'fake-relay', version: '0' } });
  if (method === 'session/new') {
    const sessionId = `prov-${process.pid}-${seq++}`;
    state[sessionId] = { cwd: params.cwd, mode: 'read-only', turns: 0 };
    save(state);
    return reply({ sessionId, configOptions: options('read-only') });
  }
  if (method === 'session/resume') {
    if (!state[params.sessionId]) return fail('no rollout found for thread');
    state[params.sessionId].cwd = params.cwd;
    save(state);
    return reply({ configOptions: options(state[params.sessionId].mode) });
  }
  if (method === 'session/set_config_option') {
    if (process.env.FAKE_MODE_STUCK !== '1') { state[params.sessionId].mode = params.value; save(state); }
    return reply({ configOptions: options(state[params.sessionId].mode) });
  }
  if (method === 'session/cancel') { cancelled.add(params.sessionId); return; }
  if (method === 'session/prompt') {
    cancelled.delete(params.sessionId);
    state[params.sessionId].turns += 1;
    save(state);
    return reply({ stopReason: await prompt(params.sessionId, params.prompt.map((b) => b.text || '').join('\n')) });
  }
  if (id !== undefined) fail(`unknown method ${method}`);
}).on('close', () => process.exit(0));
