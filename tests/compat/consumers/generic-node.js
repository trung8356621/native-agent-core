'use strict';

// Generic Node.js application: sessions, streaming events, errors, provider discovery. Synthetic, no business logic.
const { nac, fakeAgent, workspace, check, done } = require('./_load');

async function main() {
  const { createAgent, EVENT_TYPES, SESSION_STATES, ERROR_CODES, errorInfo, AUTH_EVENTS } = nac;
  check(Array.isArray(EVENT_TYPES) && EVENT_TYPES.includes('message.delta') && EVENT_TYPES.includes('turn.completed'), 'EVENT_TYPES keeps 0.1 values');
  check(SESSION_STATES.includes('ready') && SESSION_STATES.includes('closed'), 'SESSION_STATES');
  check(ERROR_CODES.AUTH_REQUIRED === 'auth_required' && ERROR_CODES.QUOTA_EXHAUSTED === 'quota_exhausted', 'ERROR_CODES');
  check(AUTH_EVENTS.includes('auth.device_code_required'), 'AUTH_EVENTS');

  const agent = createAgent({ appId: 'generic-app', provider: 'mock-acp', workspace: workspace('generic'), mockAgentPath: fakeAgent });
  const providers = await agent.listProviders();
  const mock = providers.find((p) => p.id === 'mock-acp');
  check(mock && typeof mock.availability === 'string' && mock.capabilities && 'streaming' in mock.capabilities, 'listProviders shape');

  const events = [];
  const session = await agent.createSession();
  check(typeof session.id === 'string' && session.state === 'ready', 'session ready');
  const result = await session.run({ prompt: 'hello', onEvent: (e) => events.push(e) });
  check(result.status === 'completed' && result.text === 'Hello turn-1' && typeof result.turnId === 'string', 'run result shape');
  for (const e of events) {
    check(typeof e.type === 'string' && e.appId === 'generic-app' && e.sessionId === session.id && typeof e.timestamp === 'string', 'event envelope');
  }
  check(events.some((e) => e.type === 'message.delta'), 'streaming deltas');

  try { await agent.createSession({ providerId: 'does-not-exist' }); check(false, 'unknown provider must throw'); } catch (err) {
    if (err.contract) throw err;
    check(err.kind === 'unsupported' && err.code === 'unsupported', 'error kind + code');
    check(errorInfo(err).action === 'none', 'errorInfo');
  }

  const matrix = agent.getCompatibilityMatrix();
  check(matrix.some((r) => r.providerId === 'opencode' && r.capabilities.deviceCode), 'compatibility matrix');
  await session.close();
  await agent.shutdown();
  done('generic-node');
}

main().catch((err) => { console.error('FAIL generic-node', err.message); process.exit(1); });
