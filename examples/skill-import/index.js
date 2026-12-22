'use strict';

/**
 * Import a skill source and list what discovery found. No AI provider is needed.
 *   node examples/skill-import/index.js                      # bundled sample skills (offline)
 *   node examples/skill-import/index.js owner/repo [path]    # a public GitHub repository (network)
 */
const path = require('node:path');
const { createSkillManager, createFileSystemSkillStore } = require('../..');

async function main() {
  const skills = createSkillManager({
    appId: 'example-skill-import',
    storage: createFileSystemSkillStore({ root: path.join(__dirname, '.workspace', 'skills') }),
  });
  skills.on('progress', (e) => { if (e.stage !== 'download') console.log(`[${e.stage}]`, e.repository || e.commitSha || ''); });

  const [repository, subPath] = process.argv.slice(2);
  const source = repository
    ? await skills.importGithub({ repository, path: subPath })
    : await skills.importLocal({ path: path.join(__dirname, '..', 'shared', 'sample-skills') });

  console.log(`source ${source.id} ${source.repository || 'local'} ${source.commitSha || ''}`);
  console.log(`license ${source.license.spdx || 'unknown'} (${source.license.confidence}), ${source.fileCount} files, ${source.textFileCount} text`);

  const catalog = await skills.discover(source);
  for (const skill of catalog.skills) {
    const required = skill.requirements.filter((r) => r.required).map((r) => r.id);
    console.log(`- ${skill.id} [${skill.portability}] ${skill.description}`);
    if (required.length) console.log(`    needs: ${required.join(', ')}`);
  }
  for (const d of catalog.diagnostics.slice(0, 10)) console.log(`  ${d.severity} ${d.code}: ${d.message}`);
}

main().catch((err) => {
  console.error(err.code || err.kind || 'error', err.message);
  process.exit(1);
});
