'use strict';

const { McpRegistry } = require('../..');

const registry = new McpRegistry({ allowedTransports: ['http'] });
registry.register({
  type: 'http',
  name: 'demo',
  url: 'https://example.test/mcp',
  headers: [{ name: 'Authorization', value: 'Bearer demo-token' }],
});

const described = registry.describe('demo');
process.stdout.write(JSON.stringify(described, null, 2) + '\n');
