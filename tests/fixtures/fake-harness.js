'use strict';
/** Test double of `dsh --profile acp`: every prompt becomes one Messages request to DEEPSEEK_BASE_URL. TOOL in the prompt offers a tool. */
const readline = require('node:readline');
const sessions = new Map();
const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const rl = readline.createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentInfo: { name: 'fake-harness', version: '0' }, authMethods: [], agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { embeddedContext: false }, sessionCapabilities: { resume: {} } } } });
  if (method === 'session/new') {
    const sessionId = `h${sessions.size + 1}`;
    sessions.set(sessionId, []);
    return send({ id, result: { sessionId, configOptions: [], _meta: { mcp: params.mcpServers.length } } });
  }
  if (method !== 'session/prompt') return undefined;
  const messages = sessions.get(params.sessionId);
  const text = params.prompt.map((b) => b.text).join('');
  messages.push({ role: 'user', content: [{ type: 'text', text }] });
  const res = await fetch(`${process.env.DEEPSEEK_BASE_URL}/v1/messages`, {
    method: 'POST', headers: { 'x-api-key': process.env.DEEPSEEK_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-flash', stream: true, max_tokens: 256000, messages, tools: text.includes('TOOL') ? [{ name: 'read' }] : [], dsh_session_log: 'x' }),
  });
  if (!res.ok) return send({ id, error: { code: -32000, message: `HTTP ${res.status}` } });
  await res.text();
  const env = Object.keys(process.env).filter((k) => /SECRET|KEY|TOKEN/i.test(k)).join(',');
  send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `OK ${env}` } } } });
  messages.push({ role: 'assistant', content: [{ type: 'text', text: 'OK' }] });
  return send({ id, result: { stopReason: 'end_turn' } });
});
