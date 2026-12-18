'use strict';

/**
 * Skill ecosystem walkthrough (no provider, no network, no API key):
 *
 *  1. The host declares a generic capability taxonomy and a tool catalog.
 *  2. Two sample skills are imported and ported once with the deterministic mock porter.
 *  3. Readiness is computed per user and site — knowledge stays available without tools.
 *  4. A tool is connected: readiness improves immediately, without porting again.
 *  5. Permission is withdrawn, the tool is removed: the limitation comes back.
 *  6. Tool demand and a budgeted knowledge context are produced.
 *
 * Run: node examples/skill-ecosystem
 */
const path = require('node:path');
const {
  createSkillManager, createInMemorySkillStore, createMockPortingAgent,
  createCapabilityTaxonomy, createToolRegistry, createSkillEcosystem,
} = require('../..');

// Host vocabulary. Core ships none of these: every application defines its own.
const taxonomy = createCapabilityTaxonomy([
  { id: 'page.fetch', display_name: 'Fetch a public page', category: 'web', data: { mode: 'live' }, detect: { terms: ['webfetch', 'fetch the page'], requirement_ids: ['network:network.fetch', 'tool:WebFetch'] } },
  { id: 'page.clean', display_name: 'Extract main content', category: 'web', detect: { files: ['clean_html.py'] } },
  { id: 'transcript.read', display_name: 'Read a meeting transcript', category: 'documents', detect: { terms: ['transcript'] } },
]);

const tools = createToolRegistry([
  { id: 'app.fetcher', name: 'Built-in page fetcher', kind: 'native', implementation: 'implemented', cost: 'included', requires_auth: false, provides: [{ capability: 'page.fetch', data: { mode: 'live' } }, { capability: 'page.clean', quality: 'partial', limitations: ['Heuristic extraction.'] }] },
  { id: 'vendor.reader', name: 'Vendor reader API', kind: 'service', implementation: 'suggested', cost: 'paid', homepage: 'https://example.com', provides: [{ capability: 'page.fetch' }] },
]);

// Legacy host capabilities used by the porting prompt (schema 1.0 mapping) stay supported.
const capabilities = [
  { id: 'transcript.read', description: 'Read the meeting transcript the user selected', permissions: ['read'] },
  { id: 'web.page.read', description: 'Fetch a public page and return its main text', permissions: ['read'], satisfies: ['network:network.fetch'] },
];

const scope = { userId: 'user-1', siteId: 'workspace-a', permissions: ['read'] };

function show(title, readiness) {
  console.log(`\n${title}`);
  for (const r of readiness) {
    const c = r.dimensions.capabilities.coverage;
    console.log(`  ${r.skill_id.padEnd(14)} knowledge=${r.dimensions.knowledge.status.padEnd(9)} analysis=${r.dimensions.execution.analysis.padEnd(13)} ${c.total ? `required satisfied ${c.satisfied}/${c.total}` : 'no required capability'}  labels=${r.labels.join(',')}`);
    for (const m of r.missing_required) console.log(`      missing ${m.capability || m.requirement_id}: ${m.state} (${m.reason})`);
  }
}

async function main() {
  const manager = createSkillManager({ appId: 'example-skill-ecosystem', agent: createMockPortingAgent(), storage: createInMemorySkillStore(), capabilities, taxonomy });
  const eco = createSkillEcosystem({ taxonomy, tools, manager });
  eco.on('readiness.changed', (e) => console.log(`  [rematch] ${e.reason} → revision ${e.revision}`));

  const snapshot = await manager.importLocal({ path: path.join(__dirname, '..', 'shared', 'sample-skills') });
  const preview = await manager.port({ source: snapshot, skillIds: ['meeting-notes', 'page-summary'] });
  await manager.activate(preview.id, { skillIds: ['meeting-notes', 'page-summary'] });

  show('1) Ported once. No tool connected for this user/site:', await eco.readinessAll(scope));

  const knowledge = eco.layersFor(await manager.get('page-summary')).knowledge;
  console.log(`\n   page-summary keeps ${knowledge.sections.length} knowledge section(s) and ${knowledge.gaps.length} recorded gap(s) without any tool.`);

  // The built-in fetcher needs no sign-in: it is usable as soon as it is registered (already above).
  // Simulate a disconnected state for this site, then connect it.
  tools.setState('app.fetcher', { connection: 'disconnected' }, scope);
  show('2) Fetcher disconnected for this site:', await eco.readinessAll(scope));
  tools.setState('app.fetcher', { connection: 'connected', authorized: true, granted_access: ['read'] }, scope);
  show('3) Fetcher connected — no new port:', await eco.readinessAll(scope));

  tools.setState('app.fetcher', { connection: 'connected', authorized: false }, scope);
  show('4) Permission withdrawn:', await eco.readinessAll(scope));

  tools.unregister('app.fetcher');
  show('5) Fetcher removed:', await eco.readinessAll(scope));

  const demand = await eco.demand(scope);
  console.log('\n6) Tool demand (each skill counted once per capability):');
  for (const row of demand.rows) console.log(`  ${row.display_name}: ${row.affected_skills} skill(s), required ${row.required}; options: ${row.suggested_tools.map((t) => `${t.name} (${t.cost})`).join(', ') || 'none'}`);

  const ctx = await eco.knowledgeContext({ task: 'summarize a public page', budget: 400 }, scope);
  console.log(`\n7) Knowledge context: ${ctx.selected.length} section(s), ${ctx.budget.used}/${ctx.budget.limit} estimated tokens, ${ctx.omitted.length} omitted.`);
  console.log(ctx.context.split('\n').slice(0, 6).map((l) => `   ${l}`).join('\n'));
  eco.dispose();
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
