'use strict';

const path = require('node:path');
const { createAgent } = require('../..');

async function main() {
  const agent = createAgent({
    appId: 'example-stream',
    workspace: path.join(__dirname, '.workspace'),
    provider: 'mock-acp',
    mockAgentPath: path.join(__dirname, '..', 'shared', 'fake-acp-agent.js'),
  });
  const session = await agent.createSession();
  process.stdout.write('stream: ');
  const result = await session.run({
    prompt: 'stream a short reply',
    onEvent: (event) => {
      if (event.type === 'message.delta' && event.event && event.event.text) {
        process.stdout.write(event.event.text);
      }
    },
  });
  process.stdout.write('\nstatus=' + result.status + '\n');
  await session.close();
  await agent.shutdown();
}

main().catch((err) => {
  console.error(err.kind || 'error', err.message);
  process.exit(1);
});
