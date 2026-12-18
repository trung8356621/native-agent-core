'use strict';

// SEO-style consumer: skills + capability matching + restricted analysis session + quota helpers.
// Synthetic data only: no real site, API or business rule.
const path = require('node:path');
const fs = require('node:fs');
const { nac, pkgDir, fakeAgent, workspace, check, done } = require('./_load');

async function main() {
  const { createAgent, createPermissionEngine, createSkillManager, createCapabilityRegistry, quota } = nac;
  const registry = createCapabilityRegistry([
    { id: 'content.read', description: 'Read a draft article', permissions: ['read'], satisfies: ['filesystem:filesystem.read'] },
    { id: 'report.read', description: 'Read a traffic report', permissions: ['read'] },
  ]);
  const manager = createSkillManager({ appId: 'seo-style', namespace: 'site-1', capabilities: registry });
  const source = await manager.importLocal({ path: path.join(pkgDir, 'examples', 'shared', 'sample-skills') });
  const catalog = await manager.discover(source);
  check(catalog.skills.some((s) => s.id === 'page-summary'), 'skill discovery');

  const notice = quota.providerQuotaNotice('Individual quota reached. Resets in 2h.', new Date('2030-01-01T00:00:00Z'));
  check(notice && notice.reset_at === '2030-01-01T02:00:00.000Z', 'quota notice parsing');

  const ws = workspace('seo');
  fs.writeFileSync(path.join(ws, 'draft.md'), '# Draft');
  const real = fs.realpathSync.native(ws);
  const asked = [];
  const engine = createPermissionEngine({
    appId: 'seo-style', profile: 'restricted',
    rules: [{ effect: 'allow', operations: ['file.read'], resources: [`${real}/**`] }],
    onRequest: async (r) => { asked.push(r.operation); return { decision: 'deny', scope: 'once' }; },
  });
  const agent = createAgent({ appId: 'seo-style', provider: 'mock-acp', workspace: ws, mockAgentPath: fakeAgent, permissions: engine });
  const session = await agent.createSession({ profile: 'restricted' });
  check(session.security.profile === 'restricted' && session.security.osIsolation === false, 'security description');
  const read = await session.run({ prompt: `CANARY_READ path=${path.join(real, 'draft.md')}` });
  check(read.security && read.security.trusted === true, 'allowed read is trusted');
  const write = await session.run({ prompt: `CANARY_WRITE path=${path.join(real, 'out.md')}` });
  check(!fs.existsSync(path.join(real, 'out.md')), 'write denied by default');
  check(write.status !== 'completed' || !write.security || write.security.violations.length === 0, 'no unreported write');
  await session.close();
  await agent.shutdown();
  done('seo-style');
}

main().catch((err) => { console.error('FAIL seo-style', err.code || err.kind || '', err.message); process.exit(1); });
