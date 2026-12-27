'use strict';

/** Fake `codex app-server` with only skills/list. FAKE_SKILLS: 'ok' | 'stuck' (rules ignored) | 'odd' (unknown shape). */
const rules = process.argv.join(' ');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  const reply = (result) => process.stdout.write(`${JSON.stringify({ id, result })}\n`);
  if (method === 'initialize') reply({});
  if (method !== 'skills/list') return;
  if (process.env.FAKE_SKILLS === 'odd') { reply({ data: [{ skills: [{ title: 'x' }] }] }); return; }
  const skill = (scope, path) => ({ name: path, scope, path, enabled: process.env.FAKE_SKILLS === 'stuck' || !rules.includes(JSON.stringify(path)) });
  reply({ data: [{ skills: [skill('user', '/home/u/.agents/skills/a/SKILL.md'), skill('user', 'C:\\u\\b\\SKILL.md'), skill('repo', '/repo/.agents/skills/r/SKILL.md')] }] });
});
