'use strict';

const path = require('node:path');
const { createAgent } = require('../..');

async function main() {
  const agent = createAgent({
    appId: 'example-node',
    workspace: path.join(__dirname, '.workspace'),
    includeBuiltinProviders: true,
    mockAgentPath: path.join(__dirname, '..', '..', 'tests', 'fixtures', 'fake-acp-agent.js'),
    provider: 'mock-acp',
    permissionPolicy: { allowedTools: [], autoAllowTools: false },
  });
  const session = await agent.createSession();
  const result = await session.run({
    prompt: 'hello from node',
    onEvent: (event) => {
      if (event.type === 'message.delta' && event.event && event.event.text) process.stdout.write(event.event.text);
    },
  });
  process.stdout.write('\n' + result.status + '\n');
  await session.close();
  await agent.shutdown();
}

main().catch((err) => {
  console.error(err.kind || 'error', err.message);
  process.exit(1);
});
