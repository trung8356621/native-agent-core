'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { skills, createSkillManager, createMockPortingAgent } = require('../../src/index');
const { copyFixture, fakeGithub, fixtureRepo, commitSha, HOST_CAPABILITIES, tmp } = require('./helpers');

const ALPHA_V2 = `---
name: alpha-writing
description: Review a draft article for clarity, structure and tone.
license: MIT
metadata:
  category: writing
---

# Alpha writing review

## Method

1. Read the whole draft before commenting.
2. Check the tone against the audience.
3. You must keep the author's voice.
`;

async function githubSetup() {
  const base = fixtureRepo();
  const repos = { 'acme/skills': base.repo };
  const fetchImpl = fakeGithub(repos);
  const agent = createMockPortingAgent();
  const manager = createSkillManager({ appId: 'test-app', agent, capabilities: HOST_CAPABILITIES, fetchImpl });
  const source = await manager.importGithub({ repository: 'acme/skills', ref: 'main' });
  const preview = await manager.port({ source, skillIds: ['alpha-writing', 'beta-audit'] });
  await manager.activate(preview.id);
  const push = (changes) => {
    const files = { ...base.repo.commits[base.repo.refs.main], ...changes };
    for (const [k, v] of Object.entries(files)) if (v === null) delete files[k];
    const sha = commitSha(files);
    base.repo.commits[sha] = files;
    base.repo.refs.main = sha;
    base.repo.refs.HEAD = sha;
    return sha;
  };
  return { manager, agent, fetchImpl, push, source };
}

test('activation is explicit, records history, and rollback restores any earlier version', async () => {
  const { manager } = await githubSetup();
  const listed = await manager.list();
  assert.equal(listed.find((s) => s.skill_id === 'alpha-writing').active_version, '1');
  const v1 = await manager.get('alpha-writing');
  assert.equal(v1.native_version, '1');

  const snapshotId = (await manager.list())[0].source && (await manager.readState('alpha-writing')).source.snapshot_id;
  const again = await manager.port({ source: snapshotId, skillIds: ['alpha-writing'] });
  assert.equal(again.items[0].candidate_version, '2');
  assert.equal((await manager.get('alpha-writing')).native_version, '1', 'candidate does not replace active');
  await manager.activate(again.id);
  assert.equal((await manager.get('alpha-writing')).native_version, '2');

  const rolled = await manager.rollback('alpha-writing');
  assert.deepEqual([rolled.from, rolled.to], ['2', '1']);
  assert.equal((await manager.get('alpha-writing')).native_version, '1');
  const forward = await manager.rollback('alpha-writing', '2');
  assert.equal(forward.to, '2');
  const history = await manager.history('alpha-writing');
  assert.deepEqual(history.versions.map((v) => [v.version, v.status]), [['1', 'previous'], ['2', 'active']]);
  await assert.rejects(manager.rollback('alpha-writing', '9'), (err) => err.code === 'VERSION_NOT_FOUND');
  await assert.rejects(manager.rollback('nope'), (err) => err.code === 'SKILL_NOT_FOUND');
  const report = await manager.getReport('alpha-writing', '1');
  assert.equal(report.native_version, '1');
});

test('update check uses no agent call, detects relevant changes and ignores unrelated ones', async () => {
  const { manager, agent, fetchImpl, push } = await githubSetup();
  const callsBefore = agent.calls;
  const upToDate = await manager.checkUpdates();
  assert.ok(upToDate.every((r) => r.status === 'up_to_date'));

  push({ 'README.md': '# Changed readme\n', 'assets/logo.png': 'binary-ish' });
  const unrelated = await manager.checkUpdates();
  assert.ok(unrelated.every((r) => r.status !== 'update_available'), JSON.stringify(unrelated));

  push({ 'skills/alpha/SKILL.md': ALPHA_V2 });
  const fetchesBefore = fetchImpl.calls.length;
  const events = [];
  manager.on('update.available', (e) => events.push(e.skillId));
  const results = await manager.checkUpdates();
  const alpha = results.find((r) => r.skill_id === 'alpha-writing');
  const beta = results.find((r) => r.skill_id === 'beta-audit');
  assert.equal(alpha.status, 'update_available');
  assert.deepEqual(alpha.changes.map((c) => [c.path, c.change, c.impact]), [['skills/alpha/SKILL.md', 'modified', 'content']]);
  assert.notEqual(beta.status, 'update_available');
  assert.deepEqual(events, ['alpha-writing']);
  assert.equal(agent.calls, callsBefore, 'update checks never call the agent');
  const newCalls = fetchImpl.calls.slice(fetchesBefore);
  assert.ok(newCalls.every((c) => c.url.startsWith('https://api.github.com/')), 'no file downloads during check');
  assert.equal(newCalls.length, 2, 'one commit lookup + one tree per repository');
});

test('prepared update creates a new candidate, keeps active, preserves customizations and reports conflicts', async () => {
  const { manager, push } = await githubSetup();
  const before = await manager.get('alpha-writing');
  const removable = before.instructions.find((i) => /Group findings/.test(i.text));
  assert.ok(removable);
  await manager.customize('alpha-writing', { disabled_items: [removable.id], extra_rules: [{ condition: 'the draft is for a press release', action: 'keep it under 400 words' }], notes: 'House style: British spelling.' });

  // Unchanged skill: no AI call, no candidate.
  const noChange = await manager.prepareUpdate('beta-audit');
  assert.equal(noChange.status, 'no_relevant_change');

  push({ 'skills/alpha/SKILL.md': ALPHA_V2 });
  const preview = await manager.prepareUpdate('alpha-writing');
  assert.equal(preview.type, 'update');
  const item = preview.items[0];
  assert.equal(item.status, 'ported');
  assert.equal(item.candidate_version, '2');
  assert.equal(item.active_version, '1');
  assert.ok(item.diff.instructions.removed.length || item.diff.instructions.modified.length);
  assert.ok(item.conflicts.some((c) => c.item_id === removable.id), 'customization conflict is reported');
  assert.deepEqual(item.upstream_changes.map((c) => c.path), ['skills/alpha/SKILL.md']);
  assert.equal((await manager.get('alpha-writing')).native_version, '1', 'active version untouched');

  const candidate = await manager.get('alpha-writing', { version: '2' });
  assert.equal(candidate.provenance.parent_version, '1');
  assert.notEqual(candidate.source.commit_sha, before.source.commit_sha);

  await manager.activate(preview.id);
  const custom = await manager.getCustomizations('alpha-writing');
  assert.deepEqual(custom.disabled_items, [removable.id], 'customizations survive the update');
  const ctx = await manager.buildContext({ skillIds: ['alpha-writing'], budget: 4000 });
  assert.match(ctx.context, /press release/);
  assert.match(ctx.context, /British spelling/);

  await manager.rollback('alpha-writing');
  assert.equal((await manager.get('alpha-writing')).native_version, '1');
});

test('failed update keeps the active version usable and can be retried', async () => {
  const base = fixtureRepo();
  const repos = { 'acme/skills': base.repo };
  let mode = 'default';
  const agent = createMockPortingAgent({ behavior: () => mode });
  const manager = createSkillManager({ appId: 'test-app', agent, capabilities: HOST_CAPABILITIES, fetchImpl: fakeGithub(repos) });
  const source = await manager.importGithub({ repository: 'acme/skills', ref: 'main' });
  await manager.activate((await manager.port({ source, skillIds: ['alpha-writing'] })).id);
  const files = { ...base.files, 'skills/alpha/SKILL.md': ALPHA_V2 };
  const sha = commitSha(files);
  base.repo.commits[sha] = files;
  base.repo.refs.main = sha;

  mode = 'fail';
  const failed = await manager.prepareUpdate('alpha-writing');
  assert.equal(failed.status, 'failed');
  assert.equal((await manager.get('alpha-writing')).native_version, '1');
  const ctx = await manager.buildContext({ skillIds: ['alpha-writing'] });
  assert.equal(ctx.skills[0].version, '1');

  mode = 'default';
  const retried = await manager.resumePort(failed.job_id);
  assert.equal(retried.items[0].status, 'ported');
  assert.equal((await manager.get('alpha-writing')).native_version, '1');
});

test('local source updates are detected by content hash', async () => {
  const dir = copyFixture();
  const manager = createSkillManager({ appId: 'test-app', agent: createMockPortingAgent(), capabilities: HOST_CAPABILITIES });
  const source = await manager.importLocal({ path: dir });
  await manager.activate((await manager.port({ source, skillIds: ['alpha-writing'] })).id);
  assert.equal((await manager.checkUpdates())[0].status, 'up_to_date');
  fs.writeFileSync(path.join(dir, 'skills', 'alpha', 'references', 'guide.md'), '# Style guide\n\nPrefer plain words.\n');
  const [result] = await manager.checkUpdates();
  assert.equal(result.status, 'update_available');
  assert.equal(result.changes[0].path, 'skills/alpha/references/guide.md');
});

test('license gating: unknown licenses need explicit acknowledgement', async () => {
  const dir = tmp('nac-nolicense-');
  fs.mkdirSync(path.join(dir, 'skill'));
  fs.writeFileSync(path.join(dir, 'skill', 'SKILL.md'), '---\nname: no-license\ndescription: test\n---\n\n# Steps\n\n1. Do one thing.\n');
  const manager = createSkillManager({ appId: 'test-app', agent: createMockPortingAgent() });
  const source = await manager.importLocal({ path: dir });
  const preview = await manager.port({ source });
  assert.equal(preview.items[0].license.redistributable, 'unknown');
  await assert.rejects(manager.activate(preview.id), (err) => err.code === 'ACTIVATION_BLOCKED' && err.details.blocked[0].code === 'LICENSE_ACK_REQUIRED');
  const ok = await manager.activate(preview.id, { acknowledgeLicense: true });
  assert.equal(ok.activated[0].skill_id, 'no-license');
});

test('activation re-validates against current capabilities', async () => {
  const manager = createSkillManager({ appId: 'test-app', agent: createMockPortingAgent(), capabilities: HOST_CAPABILITIES });
  const source = await manager.importLocal({ path: copyFixture() });
  const preview = await manager.port({ source, skillIds: ['beta-audit'] });
  const doc = await manager.get('beta-audit', { version: '1' });
  assert.ok(doc.required_capabilities.includes('browser.read'));
  manager.capabilities.unregister('browser.read');
  await assert.rejects(manager.activate(preview.id), (err) => err.code === 'ACTIVATION_BLOCKED' && err.details.blocked[0].code === 'VALIDATION_FAILED');
  void skills;
});
