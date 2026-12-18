'use strict';

/**
 * Restricted profile with a custom permission callback.
 *
 * The session runs in a private, verified provider job. Every tool request goes through the permission
 * engine: provider restriction → profile → mandatory exclusions → allow rules → host callback.
 * Uses the mock ACP provider: tool calls are scripted (OpenCode-shaped), no model is called.
 */
const fs = require('node:fs');
const path = require('node:path');
const { createAgent, createPermissionEngine } = require('../..');

async function main() {
  const workspace = path.join(__dirname, '.workspace');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'notes.md'), 'meeting notes');
  fs.writeFileSync(path.join(workspace, '.env'), 'API_TOKEN=example-only');
  const real = fs.realpathSync.native(workspace);

  const engine = createPermissionEngine({
    appId: 'example-restricted',
    profile: 'restricted',
    // Reads inside the workspace are allowed without asking. `.env` stays excluded: an allow rule never
    // overrides a mandatory exclusion.
    rules: [{ effect: 'allow', operations: ['file.read', 'directory.list', 'search'], resources: [`${real}/**`] }],
    // Everything else that is not rejected earlier is a question for the host (a dialog in a real app).
    onRequest: async (request) => {
      console.log(`  host asked: ${request.operation} ${request.resources.map((r) => r.value).join(', ')} (scopes: ${request.scopes.join('/')})`);
      return { decision: 'deny', scope: 'once' };
    },
  });
  engine.on('event', (e) => {
    if (e.type === 'permission.decided') console.log(`  decided: ${e.operation} -> ${e.decision} by ${e.layer} (${e.reason})`);
  });

  const agent = createAgent({
    appId: 'example-restricted',
    provider: 'mock-acp',
    workspace,
    mockAgentPath: path.join(__dirname, '..', 'shared', 'fake-acp-agent.js'),
    permissions: engine,
  });

  const session = await agent.createSession({ profile: 'restricted' });
  const info = session.security;
  console.log(`profile=${info.profile} verification=${info.verification} enforcement=${info.enforcement} osIsolation=${info.osIsolation}`);

  for (const prompt of [
    `CANARY_READ path=${path.join(real, 'notes.md')}`,
    `CANARY_READ path=${path.join(real, '.env')}`,
    `CANARY_WRITE path=${path.join(real, 'out.txt')}`,
    'CANARY_SHELL cmd=whoami',
  ]) {
    console.log(prompt.split(' ')[0]);
    const result = await session.run({ prompt });
    console.log(`  status=${result.status} trusted=${result.security.trusted} reply=${JSON.stringify(result.text || '')}`);
  }

  await session.close();
  await agent.shutdown();
  fs.rmSync(workspace, { recursive: true, force: true });
}

main().catch((err) => { console.error(err.kind || 'error', err.message); process.exitCode = 1; });
