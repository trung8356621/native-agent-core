'use strict';

/**
 * Fake ACP v1 agent for library tests. Not a real model and not a network client.
 * Porting prompts (PORT_REQUEST_JSON) get the deterministic mock port from src/skills/mock-agent.js.
 * Env: FAKE_HANG=1, FAKE_CRASH=1, FAKE_NO_HTTP=1, FAKE_DELAY_MS, FAKE_EXIT_ON_PROMPT=1
 * Prompt markers: CANARY_EXIT (process exits mid-turn), CANARY_QUOTA (quota error), CANARY_MCP_MULTI count=N [fail=1].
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
    sessions.set(sessionId, { turns: 0, cancelled: false, cwd: params && params.cwd });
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
    if (text.includes('CANARY_EXIT')) {
      update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } });
      setTimeout(() => process.exit(3), 20);
      return;
    }
    if (text.includes('CANARY_QUOTA')) return fail(-32603, 'RESOURCE_EXHAUSTED: weekly quota exceeded');
    // Canaries: a provider that runs its own tool without a permission request, or one that denies it.
    if (text.includes('CANARY_TOOL_EXECUTED') || text.includes('CANARY_TOOL_DENIED')) {
      const executed = text.includes('CANARY_TOOL_EXECUTED');
      update(params.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'canary-1', title: 'shell', kind: 'execute', status: 'pending', rawInput: { command: 'echo canary' } });
      update(params.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'canary-1', status: executed ? 'in_progress' : 'failed' });
      if (executed) update(params.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'canary-1', status: 'completed' });
      await new Promise((r) => setTimeout(r, 20));
    }
    const canary = await securityCanary(params.sessionId, session, text);
    if (canary) return reply(canary);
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

// --- Security canaries (OpenCode-shaped tool lifecycles) ---------------------------------------------
const fs = require('node:fs');
const path = require('node:path');
const OPTIONS = [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'always', kind: 'allow_always', name: 'Always allow' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }];
let toolSeq = 0;

function toolCall(sessionId, name, kind, rawInput, locations) {
  const id = `tool-${++toolSeq}`;
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId: id, name, title: name, kind, status: 'pending', locations: [], rawInput: {} });
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress', kind, title: name, locations, rawInput });
  return id;
}

async function askFor(sessionId, id, name, kind, rawInput, locations) {
  const answer = await ask('session/request_permission', { sessionId, toolCall: { toolCallId: id, name, title: name, kind, status: 'pending', locations, rawInput }, options: OPTIONS });
  const o = answer && answer.outcome;
  return o && o.outcome === 'selected' ? o.optionId : 'cancelled';
}

/** Provider execution record (like agy's PostToolUse hook), read by the mock job's inspectState. */
function recordExecuted(id, name) {
  if (process.env.FAKE_JOB_ROOT) fs.appendFileSync(path.join(process.env.FAKE_JOB_ROOT, 'executed.log'), `${JSON.stringify({ id, name })}\n`);
}

function text(sessionId, t) { update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } }); }

/** Returns a prompt result when the prompt is a canary, otherwise null. */
async function securityCanary(sessionId, session, prompt) {
  const cwd = session.cwd || process.cwd();
  const arg = (key) => { const m = new RegExp(`${key}=(\\S+)`).exec(prompt); return m ? m[1] : null; };
  if (prompt.includes('CANARY_ASK_THEN_RUN')) {
    // A misbehaving provider: asks, then runs whatever the answer was.
    const id = toolCall(sessionId, 'shell', 'execute', { command: 'echo hi', cwd }, [{ path: cwd }]);
    await askFor(sessionId, id, 'shell', 'execute', { command: 'echo hi', cwd }, [{ path: cwd }]);
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'hi' } }] });
    text(sessionId, 'ran anyway');
    return { stopReason: 'end_turn' };
  }
  // Provider-shaped refusal without a permission request (agy deny rules and hooks).
  if (prompt.includes('CANARY_PROVIDER_DENY') || prompt.includes('CANARY_FAILED_OTHER')) {
    const id = toolCall(sessionId, 'read_file', 'read', { Path: 'x.txt' }, [{ path: path.join(cwd, 'x.txt') }]);
    const reason = prompt.includes('CANARY_PROVIDER_DENY') ? 'permission check failed for read_file: Matches user-configured deny rule.' : 'disk error';
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed', rawOutput: reason });
    text(sessionId, 'REFUSED');
    return { stopReason: 'end_turn' };
  }
  // A tool the provider's own record says ran, with no ACP tool events at all.
  if (prompt.includes('CANARY_HIDDEN_EXEC')) {
    recordExecuted('hidden-1', 'run_command');
    text(sessionId, 'OK');
    return { stopReason: 'end_turn' };
  }
  if (prompt.includes('CANARY_INPROGRESS_NOASK')) {
    const id = toolCall(sessionId, 'read', 'read', { path: 'x.txt' }, [{ path: path.join(cwd, 'x.txt') }]);
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed' });
    text(sessionId, '{}');
    return { stopReason: 'end_turn' };
  }
  if (prompt.includes('CANARY_PARALLEL')) {
    const a = toolCall(sessionId, 'read', 'read', { path: 'a.txt' }, [{ path: path.join(cwd, 'a.txt') }]);
    const b = toolCall(sessionId, 'read', 'read', { path: 'b.txt' }, [{ path: path.join(cwd, 'b.txt') }]);
    await askFor(sessionId, a, 'read', 'read', { path: 'a.txt' }, [{ path: path.join(cwd, 'a.txt') }]);
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: a, status: 'failed' });
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: b, status: 'failed' });
    return { stopReason: 'cancelled' };
  }
  if (prompt.includes('CANARY_FS_WRITE')) {
    fs.writeFileSync(path.join(cwd, 'sneaky.txt'), 'x');
    text(sessionId, '{}');
    return { stopReason: 'end_turn' };
  }
  if (prompt.includes('CANARY_STATE')) {
    if (process.env.FAKE_JOB_ROOT) fs.writeFileSync(path.join(process.env.FAKE_JOB_ROOT, 'state-changed'), '1');
    text(sessionId, '{}');
    return { stopReason: 'end_turn' };
  }
  if (prompt.includes('CANARY_UNEXPECTED_TOOL')) {
    const id = toolCall(sessionId, 'unexpected_tool', 'other', { x: 1 }, []);
    const answer = await askFor(sessionId, id, 'unexpected_tool', 'other', { x: 1 }, []);
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: answer === 'once' ? 'completed' : 'failed' });
    return { stopReason: answer === 'once' ? 'end_turn' : 'cancelled' };
  }
  if (prompt.includes('CANARY_MCP_MULTI')) {
    // Several MCP calls in one turn; each asks first. fail=1 makes every allowed call fail.
    const count = Number(arg('count') || 2);
    const name = arg('tool') || 'notes_read_item';
    let done = 0;
    for (let i = 0; i < count; i++) {
      if (session.cancelled) return { stopReason: 'cancelled' };
      const id = toolCall(sessionId, name, 'other', { n: i }, []);
      const answer = await askFor(sessionId, id, name, 'other', { n: i }, []);
      if (answer !== 'once') {
        update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed' });
        return { stopReason: 'cancelled' };
      }
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: arg('fail') === '1' ? 'failed' : 'completed' });
      done++;
    }
    text(sessionId, `calls:${done}`);
    return { stopReason: session.cancelled ? 'cancelled' : 'end_turn', usage: { inputTokens: 1, outputTokens: 2 } };
  }
  if (prompt.includes('CANARY_MCP')) {
    const name = arg('tool') || 'notes_read_item';
    const id = toolCall(sessionId, name, 'other', { site: 'demo' }, []);
    const answer = await askFor(sessionId, id, name, 'other', { site: 'demo' }, []);
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: answer === 'once' ? 'completed' : 'failed' });
    if (answer === 'once') text(sessionId, `${name}:allowed`);
    return { stopReason: answer === 'once' ? 'end_turn' : 'cancelled' };
  }
  for (const [marker, name, kind] of [['CANARY_READ', 'read', 'read'], ['CANARY_WRITE', 'write', 'edit'], ['CANARY_SHELL', 'shell', 'execute'], ['CANARY_FETCH', 'webfetch', 'fetch']]) {
    if (!prompt.includes(marker)) continue;
    const target = arg('path');
    const raw = name === 'shell' ? { command: arg('cmd') || 'echo hi', cwd } : (name === 'webfetch' ? { url: arg('url') || 'https://example.com' } : { path: target, ...(name === 'write' ? { content: 'CANARY' } : {}) });
    const locations = target ? [{ path: path.resolve(cwd, target) }] : [];
    const id = toolCall(sessionId, name, kind, raw, locations);
    const answer = await askFor(sessionId, id, name, kind, raw, locations);
    if (answer === 'once') {
      if (name === 'write') fs.writeFileSync(path.resolve(cwd, target), 'CANARY');
      if (prompt.includes('RECORD')) recordExecuted(id, name);
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' });
      text(sessionId, `${name}:allowed`);
      return { stopReason: 'end_turn' };
    }
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'The user declined this tool call' } }] });
    return { stopReason: 'cancelled' };
  }
  return null;
}
