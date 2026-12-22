'use strict';

/**
 * Declare host capabilities, verify agent-proposed mappings, and plug in custom storage.
 * Shows that unknown capabilities are rejected and mutating ones need review.
 */
const { skills, createSkillManager, createCapabilityRegistry } = require('../..');

// A host storage adapter: four async methods over any database or API. This one wraps a Map.
function createMapStore() {
  const rows = new Map();
  return {
    async get(key) { return rows.has(key) ? JSON.parse(rows.get(key)) : null; },
    async put(key, value, { ifAbsent } = {}) {
      if (ifAbsent && rows.has(key) && rows.get(key) !== JSON.stringify(value)) throw new Error('immutable record exists');
      rows.set(key, JSON.stringify(value));
    },
    async delete(key) { return rows.delete(key); },
    async list(prefix = '') { return [...rows.keys()].filter((k) => k.startsWith(prefix)).sort(); },
  };
}

async function main() {
  const registry = createCapabilityRegistry([
    { id: 'article.read', description: 'Read an article draft', permissions: ['read'], satisfies: ['filesystem:filesystem.read'] },
    { id: 'browser.read', description: 'Fetch and render a public page', permissions: ['read'], satisfies: ['network:network.fetch', 'browser:*'] },
    { id: 'article.publish', description: 'Publish an article', permissions: ['write'] },
    { id: 'legacy.export', description: 'Old export API', permissions: ['read'], availability: 'unavailable' },
  ]);
  console.log('capability fingerprint', registry.fingerprint());

  const resolution = skills.resolveCapabilities({
    registry,
    requirements: [
      { id: 'network:network.fetch', kind: 'network', name: 'network.fetch', required: true },
      { id: 'browser:browser.screenshot', kind: 'browser', name: 'browser.screenshot', required: false },
      { id: 'script:scripts/export.py', kind: 'script', name: 'scripts/export.py', required: true },
      { id: 'shell:shell', kind: 'shell', name: 'shell', required: true },
    ],
    // What an agent might propose. The library verifies every entry against the registry.
    proposals: [
      { requirement_id: 'script:scripts/export.py', capability_id: 'article.publish', status: 'compatible' },
      { requirement_id: 'shell:shell', capability_id: 'host.shell', status: 'compatible' },
    ],
  });
  for (const r of resolution.requirements) console.log(`${r.requirement_id} -> ${r.capability_id || '-'}: ${r.status} (${r.reason})`);
  console.log('overall', resolution.status, 'violations', resolution.violations.map((v) => v.code).join(', '));

  const manager = createSkillManager({ appId: 'example-capabilities', namespace: 'tenant-a', capabilities: registry, storage: createMapStore() });
  const source = await manager.importLocal({ path: require('node:path').join(__dirname, '..', 'shared', 'sample-skills') });
  const catalog = await manager.discover(source);
  console.log('discovered', catalog.skills.map((s) => s.id).join(', '), '(no agent configured: porting would report provider_required)');
}

main().catch((err) => {
  console.error(err.code || err.kind || 'error', err.message);
  process.exit(1);
});
