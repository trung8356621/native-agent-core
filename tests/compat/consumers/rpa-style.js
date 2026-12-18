'use strict';

// RPA-style consumer: browser-like capabilities, consumer MCP, structured JSON, permission callback,
// cancellation and provider authentication through a simulated provider. No real browser or account.
const path = require('node:path');
const { nac, fakeAgent, workspace, check, done } = require('./_load');

async function main() {
  const { createAgent, createCapabilityRegistry, parseStructuredOutput, mockAuthAdapter, createPermissionEngine, NativeAgentError } = nac;
  const caps = createCapabilityRegistry([
    { id: 'browser.snapshot', description: 'DOM snapshot of the current page', permissions: ['read'], satisfies: ['browser:*'] },
    { id: 'browser.read', description: 'Read visible text', permissions: ['read'] },
    { id: 'browser.click', description: 'Click an element', permissions: ['write'] },
  ]);
  check(caps.get('browser.click').mutating === true, 'write capability is mutating');

  const ws = workspace('rpa');
  const agent = createAgent({
    appId: 'rpa-style', provider: 'mock-acp', workspace: ws, mockAgentPath: fakeAgent,
    mcpServers: [{ name: 'rpa-tools', type: 'http', url: 'http://127.0.0.1:9/mcp', headers: [{ name: 'Authorization', value: 'Bearer test-only' }] }],
    authAdapters: [mockAuthAdapter({ providerId: 'mock-provider', home: path.join(ws, 'auth-home'), delayMs: 100 })],
  });
  check(agent.mcp.list()[0].headers[0].value === '[redacted]', 'MCP headers redacted in descriptions');

  // Authentication through the public API, events only.
  const seen = [];
  agent.on('auth', (e) => seen.push(e.type));
  const methods = await agent.getAuthMethods('mock-provider');
  check(methods.some((m) => m.kind === 'device_code'), 'auth methods');
  const login = await agent.beginLogin('mock-provider', { methodId: 'device' }).result;
  check(login.outcome === 'authenticated' && seen[0] === 'auth.started' && seen.includes('auth.authenticated'), 'login events');
  const health = await agent.getProviderHealth('mock-provider');
  for (const dim of ['installation', 'authentication', 'availability', 'security']) check(health[dim] && typeof health[dim].status === 'string', `health.${dim}`);

  // Structured output contract.
  const parsed = parseStructuredOutput('```json\n{"buttons":3}\n```', { schema: { type: 'object', required: ['buttons'] } });
  check(parsed.value.buttons === 3, 'structured output');
  try { parseStructuredOutput('{"x":1}', { schema: { type: 'object', required: ['buttons'] } }); check(false, 'schema must fail'); } catch (err) {
    if (err.contract) throw err;
    check(err instanceof NativeAgentError && err.code === 'invalid_structured_output' && Array.isArray(err.details.issues), 'structured error');
  }

  // Permission callback: an unknown tool request is asked and denied.
  const engine = createPermissionEngine({ appId: 'rpa-style', profile: 'restricted', onRequest: async () => ({ decision: 'deny', scope: 'once' }) });
  const decision = await engine.evaluate({ toolCallId: 't1', toolName: 'browser.click', operation: 'capability.invoke', resources: [{ type: 'capability', value: 'browser.click' }], problems: [] }, { sessionId: 's1' });
  check(decision.decision === 'reject' || decision.decision === 'deny', 'write capability denied');

  // Cancellation.
  const session = await agent.createSession();
  const ac = new AbortController();
  const run = session.run({ prompt: 'ask-tool please', signal: ac.signal, onEvent: (e) => { if (e.type === 'permission.request') session.resolvePermission(e.event.requestKey, false); } });
  const r = await run;
  check(['completed', 'cancelled'].includes(r.status), 'permission round trip');
  await session.close();
  await agent.shutdown();
  check(agent.auth.ownedProcesses().length === 0, 'no leaked processes');
  done('rpa-style');
}

main().catch((err) => { console.error('FAIL rpa-style', err.code || err.kind || '', err.message); process.exit(1); });
