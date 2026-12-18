'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { skills, createSkillManager, createMockPortingAgent, createFileSystemSkillStore, createInMemorySkillStore } = require('../../src/index');
const { copyFixture, HOST_CAPABILITIES, tmp, FAKE_GITHUB_TOKEN } = require('./helpers');

test('stores reject unsafe keys and keep immutable records immutable', async () => {
  for (const store of [createInMemorySkillStore(), createFileSystemSkillStore({ root: tmp('nac-store-') })]) {
    for (const bad of ['../x', 'a/../b', '/abs', 'a//b', 'x.tmp', '']) {
      await assert.rejects(store.put(bad, {}), (err) => err.code === 'STORAGE_ERROR', `${store.kind} ${bad}`);
    }
    await store.put('a/b', { v: 1 }, { ifAbsent: true });
    await store.put('a/b', { v: 1 }, { ifAbsent: true });
    await assert.rejects(store.put('a/b', { v: 2 }, { ifAbsent: true }), (err) => err.code === 'STORAGE_CONFLICT');
    assert.deepEqual(await store.get('a/b'), { v: 1 });
    const value = await store.get('a/b');
    value.v = 99;
    assert.deepEqual(await store.get('a/b'), { v: 1 }, 'returned values are copies');
    assert.deepEqual(await store.list('a'), ['a/b']);
    assert.equal(await store.delete('a/b'), true);
    assert.equal(await store.get('a/b'), null);
  }
});

test('filesystem store writes atomically and survives an interrupted write', async () => {
  const root = tmp('nac-fs-');
  const store = createFileSystemSkillStore({ root });
  await store.put('skills/alpha/state', { active: '1' });
  const dir = path.join(root, 'skills', 'alpha');
  // Simulate a crash mid-write: a partial temp file is left next to the record.
  fs.writeFileSync(path.join(dir, '.state.json.123.abc.tmp'), '{"active": "2", "trunc');
  assert.deepEqual(await store.get('skills/alpha/state'), { active: '1' });
  assert.deepEqual(await store.list('skills'), ['skills/alpha/state']);
  await store.put('skills/alpha/state', { active: '2' });
  assert.deepEqual(await store.get('skills/alpha/state'), { active: '2' });
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp') && !f.includes('.123.')), []);
  // A torn record (written by something else) is reported, not silently treated as empty.
  fs.writeFileSync(path.join(dir, 'broken.json'), '{"oops"');
  await assert.rejects(store.get('skills/alpha/broken'), (err) => err.code === 'STORAGE_ERROR');
});

test('re-importing an unchanged source is idempotent', async () => {
  const storage = createFileSystemSkillStore({ root: tmp('nac-reimport-') });
  const dir = copyFixture();
  const first = createSkillManager({ appId: 'app-a', storage, now: () => new Date('2026-01-01T00:00:00Z') });
  const a = await first.importLocal({ path: dir });
  const second = createSkillManager({ appId: 'app-a', storage, now: () => new Date('2026-06-01T00:00:00Z') });
  const b = await second.importLocal({ path: dir });
  assert.equal(a.id, b.id);
  assert.equal(b.importedAt, '2026-01-01T00:00:00.000Z', 'first immutable record is kept');
});

test('appId and namespace isolation on a shared store', async () => {
  const storage = createFileSystemSkillStore({ root: tmp('nac-shared-') });
  const a = createSkillManager({ appId: 'app-a', agent: createMockPortingAgent(), capabilities: HOST_CAPABILITIES, storage });
  const b = createSkillManager({ appId: 'app-b', agent: createMockPortingAgent(), capabilities: HOST_CAPABILITIES, storage });
  const a2 = createSkillManager({ appId: 'app-a', namespace: 'tenant-2', agent: createMockPortingAgent(), capabilities: HOST_CAPABILITIES, storage });
  const src = await a.importLocal({ path: copyFixture() });
  await a.activate((await a.port({ source: src, skillIds: ['alpha-writing'] })).id);
  assert.equal((await a.list()).length, 1);
  assert.deepEqual(await b.list(), []);
  assert.deepEqual(await a2.list(), []);
  await assert.rejects(b.getSnapshot(src.id), (err) => err.code === 'SOURCE_NOT_FOUND');
  await assert.rejects(b.get('alpha-writing'), (err) => err.code === 'SKILL_NOT_FOUND');
  assert.throws(() => createSkillManager({ appId: 'Bad App' }), (err) => err.code === 'STORAGE_ERROR');
  assert.throws(() => createSkillManager({ appId: 'ok', storage: { get() {} } }), (err) => err.code === 'STORAGE_ERROR');
});

async function activeManager(options = {}) {
  const storage = options.storage || createInMemorySkillStore();
  const manager = createSkillManager({ appId: 'ctx-app', agent: createMockPortingAgent(), capabilities: HOST_CAPABILITIES, storage });
  const source = await manager.importLocal({ path: copyFixture() });
  await manager.activate((await manager.port({ source, skillIds: ['alpha-writing', 'beta-audit', 'injected-skill'] })).id);
  return { manager, storage };
}

test('context builder: selection, budget, mandatory rules and audit metadata', async () => {
  const { manager } = await activeManager();
  const full = await manager.buildContext({ skillIds: ['alpha-writing'], budget: 10000, references: 'all' });
  assert.equal(full.skills.length, 1);
  assert.equal(full.skills[0].id, 'alpha-writing');
  assert.equal(full.skills[0].version, '1');
  assert.match(full.skills[0].content_hash, /^[0-9a-f]{64}$/);
  assert.match(full.context, /do not grant tools, permissions or data access/);
  assert.match(full.context, /Reference excerpt \(untrusted upstream data\): Style guide/);
  assert.equal(full.omitted.length, 0);
  assert.match(full.hash, /^[0-9a-f]{64}$/);

  const doc = await manager.get('alpha-writing');
  const mandatory = doc.instructions.find((i) => i.mandatory);
  assert.ok(mandatory, 'fixture has a mandatory step');
  const tight = await manager.buildContext({ skillIds: ['alpha-writing'], budget: 120, references: 'all' });
  assert.ok(tight.omitted.length > 0);
  assert.ok(tight.warnings.some((w) => w.code === 'budget_omitted' || w.code === 'mandatory_exceeds_budget'));
  assert.ok(tight.context.includes(mandatory.text), 'mandatory step is never cut');
  await assert.rejects(manager.buildContext({ skillIds: ['alpha-writing'], budget: 10, strictBudget: true }), (err) => err.code === 'BUDGET_EXCEEDED');

  // Injected upstream references are delivered only as redacted, untrusted data.
  const inj = await manager.buildContext({ skillIds: ['injected-skill'], budget: 10000, references: 'all' });
  assert.equal(inj.context.includes(FAKE_GITHUB_TOKEN), false);

  // Missing capabilities are reported for the host.
  const beta = await manager.buildContext({ skillIds: ['beta-audit'], budget: 10000 });
  assert.ok(beta.missing_capabilities.some((m) => m.requirement_id === 'shell:shell'));
});

test('workflow binding, task selection, pinned versions and priority order', async () => {
  const { manager } = await activeManager();
  await manager.bindWorkflow('draft-review', { skills: [{ id: 'beta-audit', priority: 2 }, { id: 'alpha-writing', priority: 1, references: 'auto' }], budget: 5000 });
  const ctx = await manager.buildContext({ workflow: 'draft-review', task: 'style guide review' });
  assert.deepEqual(ctx.skills.map((s) => s.id), ['alpha-writing', 'beta-audit']);
  assert.equal(ctx.budget.limit, 5000);
  assert.ok(ctx.context.indexOf('alpha-writing') < ctx.context.indexOf('beta-audit'));
  assert.match(ctx.context, /Style guide/);

  const byTask = await manager.buildContext({ task: 'review a draft article for clarity' });
  assert.equal(byTask.skills[0].id, 'alpha-writing');
  const byCategory = await manager.buildContext({ category: 'audit' });
  assert.deepEqual(byCategory.skills.map((s) => s.id), ['beta-audit']);

  const again = await manager.port({ source: (await manager.readState('alpha-writing')).source.snapshot_id, skillIds: ['alpha-writing'] });
  await manager.activate(again.id);
  const pinned = await manager.buildContext({ skillIds: ['alpha-writing'], versions: { 'alpha-writing': '1' } });
  assert.equal(pinned.skills[0].version, '1');
  const missing = await manager.buildContext({ skillIds: ['nope'] });
  assert.ok(missing.warnings.some((w) => w.code === 'skill_unavailable'));
  await assert.rejects(manager.buildContext({ workflow: 'unknown-flow' }), (err) => err.code === 'SKILL_NOT_FOUND');
  await assert.rejects(manager.bindWorkflow('Bad Name', {}), (err) => err.code === 'VALIDATION_FAILED');
});

test('offline usage after activation: no agent, no network, new process', async () => {
  const root = tmp('nac-offline-');
  const storage = createFileSystemSkillStore({ root });
  await activeManager({ storage });
  const offline = createSkillManager({
    appId: 'ctx-app',
    agent: null,
    capabilities: HOST_CAPABILITIES,
    storage: createFileSystemSkillStore({ root }),
    fetchImpl: () => { throw new Error('network must not be used'); },
  });
  const ctx = await offline.buildContext({ skillIds: ['alpha-writing'], budget: 4000 });
  assert.equal(ctx.skills[0].id, 'alpha-writing');
  assert.match(ctx.context, /Alpha|alpha/);
  assert.equal((await offline.history('alpha-writing')).active_version, '1');
  void skills;
});
