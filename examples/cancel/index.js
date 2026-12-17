'use strict';

const path = require('node:path');
const { createAgent } = require('../..');

process.env.FAKE_DELAY_MS = process.env.FAKE_DELAY_MS || '800';

async function main() {
  const agent = createAgent({
    appId: 'example-cancel',
    workspace: path.join(__dirname, '.workspace'),
    provider: 'mock-acp',
    mockAgentPath: path.join(__dirname, '..', 'shared', 'fake-acp-agent.js'),
  });
  const session = await agent.createSession();
  const pending = session.run({ prompt: 'this turn will be cancelled' });
  await new Promise((resolve) => setTimeout(resolve, 80));
  const cancelled = session.cancel();
  const result = await pending;
  process.stdout.write('cancelRequested=' + cancelled + ' status=' + result.status + '\n');
  await session.close();
  await agent.shutdown();
}

main().catch((err) => {
  console.error(err.kind || 'error', err.message);
  process.exit(1);
});
