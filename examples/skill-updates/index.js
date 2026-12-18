'use strict';

/**
 * Detect an upstream change, port it into a new candidate, keep user customizations, activate,
 * and roll back. Uses a temporary copy of the sample skills as the "upstream".
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSkillManager, createMockPortingAgent } = require('../..');

async function main() {
  const upstream = fs.mkdtempSync(path.join(os.tmpdir(), 'nac-skill-upstream-'));
  fs.cpSync(path.join(__dirname, '..', 'shared', 'sample-skills'), upstream, { recursive: true });

  const skills = createSkillManager({
    appId: 'example-skill-updates',
    agent: createMockPortingAgent(), // deterministic stand-in, not a model
    capabilities: [{ id: 'transcript.read', description: 'Read the meeting transcript', permissions: ['read'] }],
  });

  const source = await skills.importLocal({ path: upstream });
  await skills.activate((await skills.port({ source, skillIds: ['meeting-notes'] })).id);
  await skills.customize('meeting-notes', { notes: 'Use the team glossary for product names.' });
  console.log('active', (await skills.get('meeting-notes')).native_version);

  console.log('check', (await skills.checkUpdates()).map((r) => `${r.skill_id}: ${r.status}`).join(', '));

  // Upstream changes a step.
  const file = path.join(upstream, 'meeting-notes', 'SKILL.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('List decisions with the person who made them.', 'List decisions with the person who made them and the reason.'));
  const [check] = await skills.checkUpdates();
  console.log('check', check.status, check.changes.map((c) => `${c.change} ${c.path} (${c.impact})`).join(', '));

  const preview = await skills.prepareUpdate('meeting-notes');
  const item = preview.items[0];
  console.log(`candidate v${item.candidate_version} (active v${item.active_version}) modified instructions: ${item.diff.instructions.modified.join(', ') || 'none'}`);
  console.log('conflicts', item.conflicts.length);

  await skills.activate(preview.id);
  console.log('active', (await skills.get('meeting-notes')).native_version, 'notes kept:', (await skills.getCustomizations('meeting-notes')).notes);

  const rolled = await skills.rollback('meeting-notes');
  console.log(`rolled back ${rolled.from} -> ${rolled.to}`);
  fs.rmSync(upstream, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err.code || err.kind || 'error', err.message);
  process.exit(1);
});
