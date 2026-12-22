'use strict';

const path = require('node:path');
const os = require('node:os');
const { permission, createPermissionEngine } = require('../..');

async function main() {
  // 1. Legacy ACP policy (standard profile): allowlist of tool names, default deny.
  const denied = permission.decidePermission({
    toolCall: { title: 'run_command', kind: 'execute' },
    options: [{ optionId: 'reject', kind: 'reject_once' }],
  }, { allowedTools: ['demo.echo'], autoAllowTools: true });
  const allowed = permission.decidePermission({
    toolCall: { title: 'demo.echo' },
    options: [
      { optionId: 'allow', kind: 'allow_once' },
      { optionId: 'reject', kind: 'reject_once' },
    ],
  }, { allowedTools: ['demo.echo'], autoAllowTools: true });
  console.log(`policy: shell=${denied.decision} allowlisted=${allowed.decision}`);

  // 2. Permission engine (restricted profile): operations and resources, not tool names.
  const ws = path.join(os.tmpdir(), 'nac-permission-example');
  const engine = createPermissionEngine({
    appId: 'example-permission',
    profile: 'restricted',
    rules: [{ effect: 'allow', operations: ['file.read'], resources: [`${ws}/**`] }],
    onRequest: async (request) => ({ decision: request.operation === 'network' ? 'allow' : 'deny', scope: 'session' }),
  });
  const ask = (operation, type, value) => engine.evaluate({ toolCallId: 't', toolName: 'demo', operation, resources: [{ type, value }], problems: [] }, { sessionId: 's1' });
  for (const [label, op, type, value] of [
    ['read workspace file', 'file.read', 'path', path.join(ws, 'notes.md')],
    ['read .env in workspace', 'file.read', 'path', path.join(ws, '.env')],
    ['read SSH key', 'file.read', 'path', path.join(os.homedir(), '.ssh', 'id_ed25519')],
    ['shell', 'shell', 'command', 'whoami'],
    ['fetch a page', 'network', 'url', 'https://example.com/'],
    ['fetch it again', 'network', 'url', 'https://example.com/'],
  ]) {
    const r = await ask(op, type, value);
    console.log(`engine: ${label} -> ${r.decision} (${r.layer}${r.protected ? ', protected' : ''})`);
  }
}

main().catch((err) => { console.error(err.message); process.exitCode = 1; });
