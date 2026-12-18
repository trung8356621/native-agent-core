'use strict';

/**
 * A long-lived chat connection for an application (for example an Electron main process).
 *
 * SecuredConnection owns one private, verified provider job. Unknown tool requests reach the application
 * as `approval.required` events that carry `permission` (operation, resources, offered scopes); the app
 * answers with resolvePermission(requestKey, { decision, scope }). Requests rejected by provider security,
 * the profile or a mandatory exclusion never reach the app.
 *
 * Uses the mock ACP provider (scripted OpenCode-shaped tool calls). For OpenCode, pass
 * `opencodeProviderSecurity({ resolveBinary })` as `security` instead.
 */
const fs = require('node:fs');
const path = require('node:path');
const {
  buildBuiltinProviders, createPermissionEngine, createMemoryRuleStore, createSecuredConnection, AcpProxyConnection,
} = require('../..');

async function main() {
  const workspace = path.join(__dirname, '.workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const real = fs.realpathSync.native(workspace);
  const mockAgentPath = path.join(__dirname, '..', 'shared', 'fake-acp-agent.js');
  const mock = buildBuiltinProviders({ settings: () => ({}), runtimeDir: path.join(workspace, '.runtime'), includeMock: true, mockAgentPath })
    .find((p) => p.id === 'mock-acp');

  const store = createMemoryRuleStore(); // createJsonFileRuleStore(file) keeps "always" decisions across restarts
  const engine = createPermissionEngine({ appId: 'example-chat', profile: 'restricted', store });
  const conn = createSecuredConnection({
    security: mock.security,
    connect: (runtime, policy) => new AcpProxyConnection({ runtime, policy, clientInfo: { name: 'example-chat', version: '1.0.0' } }),
    engine,
    workspace,
  });

  // The "dialog": this demo allows writes for the rest of the session and records what it was shown.
  conn.on('session-event', (sessionId, event) => {
    if (event.type === 'approval.required') {
      const p = event.permission;
      console.log(`  dialog: ${p.operation} ${p.resources.map((r) => r.value).join(', ')} [${p.scopes.join(' | ')}]`);
      conn.resolvePermission(event.requestKey, { decision: 'allow', scope: 'session' });
    } else if (event.type === 'security') {
      console.log(`  security: ${event.security.type}`);
    }
  });

  await conn.start();
  console.log(JSON.stringify(conn.describeSecurity(), null, 2).split('\n').slice(0, 8).join('\n'));
  const created = await conn.newSession({ cwd: workspace, mcpServers: [] });
  const sessionId = typeof created === 'string' ? created : created.sessionId;

  const target = path.join(real, 'draft.md');
  for (const prompt of [`CANARY_WRITE path=${target}`, `CANARY_WRITE path=${target}`, 'CANARY_SHELL cmd=whoami']) {
    console.log(prompt.split(' ')[0]);
    console.log(`  stopReason=${await conn.prompt(sessionId, prompt)}`);
  }

  conn.stop();
  await new Promise((r) => setTimeout(r, 500));
  fs.rmSync(workspace, { recursive: true, force: true });
}

main().catch((err) => { console.error(err.kind || 'error', err.message); process.exitCode = 1; });
