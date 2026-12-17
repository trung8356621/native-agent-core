'use strict';

/**
 * Port a skill with the existing agent runtime, review the preview, activate, and build context.
 * Uses the mock ACP provider: the "port" is a deterministic restructuring, not a model answer.
 * Replace provider/mockAgentPath with a real provider to port with a model.
 */
const path = require('node:path');
const { createAgent, createSkillManager, createFileSystemSkillStore } = require('../..');

async function main() {
  const workspace = path.join(__dirname, '.workspace');
  // A dedicated porting agent: no MCP servers, default-deny permissions.
  const agent = createAgent({
    appId: 'example-skill-porting',
    provider: 'mock-acp',
    workspace,
    mockAgentPath: path.join(__dirname, '..', 'shared', 'fake-acp-agent.js'),
    permissionPolicy: { allowedTools: [], autoAllowTools: false },
  });

  const skills = createSkillManager({
    appId: 'example-skill-porting',
    agent,
    storage: createFileSystemSkillStore({ root: path.join(workspace, 'skills') }),
    capabilities: [
      { id: 'transcript.read', description: 'Read the meeting transcript the user selected', permissions: ['read'] },
      { id: 'web.page.read', description: 'Fetch a public page and return its main text', permissions: ['read'], satisfies: ['network:network.fetch'] },
    ],
    hostGuidance: 'Write instructions for a desktop assistant. Keep steps short.',
  });

  const source = await skills.importLocal({ path: path.join(__dirname, '..', 'shared', 'sample-skills') });
  const preview = await skills.port({ source, skillIds: ['meeting-notes', 'page-summary'] });

  for (const item of preview.items) {
    console.log(`${item.skill_id}: ${item.status} v${item.candidate_version} compatibility=${item.compatibility && item.compatibility.status}`);
    for (const m of item.capability_mappings || []) console.log(`    ${m.requirement_id} -> ${m.capability_id || '-'} (${m.status})`);
    if (item.missing_capabilities && item.missing_capabilities.length) console.log(`    missing: ${item.missing_capabilities.join(', ')}`);
  }

  // The host shows the preview; activation happens only after the user confirms.
  const result = await skills.activate(preview.id);
  console.log('activated', result.activated.map((a) => `${a.skill_id}@${a.version}`).join(', '));

  const context = await skills.buildContext({ skillIds: ['meeting-notes'], budget: 1500, references: 'auto', task: 'meeting note format' });
  console.log(`context ${context.budget.used}/${context.budget.limit} tokens, skills ${context.skills.map((s) => `${s.id}@${s.version}`).join(', ')}`);
  console.log(context.context.split('\n').slice(0, 12).join('\n'));

  await agent.shutdown();
}

main().catch((err) => {
  console.error(err.code || err.kind || 'error', err.message);
  process.exit(1);
});
