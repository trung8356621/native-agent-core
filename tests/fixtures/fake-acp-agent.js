'use strict';

/**
 * Fake ACP v1 agent for library tests. Not a real model and not a network client.
 * Porting prompts (PORT_REQUEST_JSON) get the deterministic mock port from src/skills/mock-agent.js.
 * Env: FAKE_HANG=1, FAKE_CRASH=1, FAKE_NO_HTTP=1, FAKE_DELAY_MS, FAKE_EXIT_ON_PROMPT=1
 */
const readline = require('node:readline');

const sessions = new Map();
let nextReq = 1000;
const pending = new Map();

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function update(sessionId, update) { send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }); }

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method && msg.id !== undefined) { onRequest(msg); return; }
  if (msg.method === 'session/cancel') { onRequest(msg); return; }
  if (msg.id != null && pending.has(msg.id)) {
    pending.get(msg.id)(msg.result || msg);
    pending.delete(msg.id);
  }
});
rl.on('close', () => process.exit(0));

function ask(method, params) {
  const id = nextReq++;
  send({ jsonrpc: '2.0', id, method, params });
  return new Promise((resolve) => pending.set(id, resolve));
}

async function onRequest(msg) {
  const { id, method, params } = msg;
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
  if (method === 'initialize') {
    return reply({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: true, close: true },
        mcpCapabilities: { http: process.env.FAKE_NO_HTTP !== '1' },
        promptCapabilities: { embeddedContext: true },
      },
      authMethods: [],
      agentInfo: { name: 'fake-acp', version: '0.0.1' },
    });
  }
  if (method === 'session/new') {
    const sessionId = `sess-${sessions.size + 1}`;
    sessions.set(sessionId, { turns: 0, cancelled: false });
    return reply({
      sessionId,
      configOptions: [{
        id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'fake-model',
        options: [{ value: 'fake-model', name: 'Fake Model' }, { value: 'fake-model-b', name: 'Fake Model B' }],
      }],
    });
  }
  if (method === 'session/resume' || method === 'session/load') {
    if (!sessions.has(params.sessionId)) sessions.set(params.sessionId, { turns: 0, cancelled: false });
    return reply({ configOptions: [] });
  }
  if (method === 'session/set_config_option') return reply({ configOptions: [] });
  if (method === 'session/cancel') {
    const s = sessions.get(params.sessionId);
    if (s) s.cancelled = true;
    return;
  }
  if (method === 'session/prompt') {
    if (process.env.FAKE_CRASH === '1' || process.env.FAKE_EXIT_ON_PROMPT === '1') process.exit(2);
    const session = sessions.get(params.sessionId) || { turns: 0, cancelled: false };
    sessions.set(params.sessionId, session);
    session.cancelled = false;
    session.turns += 1;
    const text = (params.prompt || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    // Canaries: a provider that runs its own tool without a permission request, or one that denies it.
    if (text.includes('CANARY_TOOL_EXECUTED') || text.includes('CANARY_TOOL_DENIED')) {
      const executed = text.includes('CANARY_TOOL_EXECUTED');
      update(params.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'canary-1', title: 'shell', kind: 'execute', status: 'pending', rawInput: { command: 'echo canary' } });
      update(params.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'canary-1', status: executed ? 'in_progress' : 'failed' });
      if (executed) update(params.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'canary-1', status: 'completed' });
      await new Promise((r) => setTimeout(r, 20));
    }
    if (text.includes('PORT_REQUEST_JSON')) {
      // Skill porting request: answer with the deterministic mock port (not a model).
      const { mockPortOutput } = require('../../src/skills/mock-agent');
      const out = JSON.stringify(mockPortOutput(text));
      for (let i = 0; i < out.length; i += 4000) update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: out.slice(i, i + 4000) } });
    } else if (/ask-tool/.test(text)) {
      const decision = await ask('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'demo-1', title: 'demo.echo', kind: 'other', rawInput: { tool: 'demo.echo' } },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
      });
      const outcome = decision && decision.outcome && decision.outcome.outcome;
      update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `permission:${outcome || 'none'}` } });
    } else if (/shell/.test(text)) {
      await ask('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'shell-1', title: 'run_command', kind: 'execute', rawInput: { command: 'echo hi' } },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
      });
      update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'shell-asked' } });
    } else {
      const delay = Number(process.env.FAKE_DELAY_MS || 0);
      update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } });
      if (delay) await new Promise((r) => setTimeout(r, delay));
      if (process.env.FAKE_HANG === '1') {
        while (!session.cancelled) await new Promise((r) => setTimeout(r, 20));
        return reply({ stopReason: 'cancelled' });
      }
      if (session.cancelled) return reply({ stopReason: 'cancelled' });
      update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `turn-${session.turns}` } });
      update(params.sessionId, { sessionUpdate: 'usage_update', used: 3, size: 10 });
    }
    return reply({ stopReason: session.cancelled ? 'cancelled' : 'end_turn', usage: { inputTokens: 1, outputTokens: 2 } });
  }
  if (id != null) fail(-32601, `unknown method ${method}`);
}
