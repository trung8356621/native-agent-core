'use strict';

// Saved (persistent) and session decisions are isolated by application, user, operation and resource.
// Several engines share one JSON rule file, the way one desktop installation serves several accounts.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPermissionEngine, createJsonFileRuleStore, createMemoryRuleStore } = require('../../src/security');

function setup() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nac-rules-')));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws);
  for (const f of ['a.md', 'b.md']) fs.writeFileSync(path.join(ws, f), 'x');
  return { root, ws, file: path.join(root, 'rules.json') };
}

const req = (operation, file, id = 't') => ({ toolCallId: id, toolName: 'tool', operation, resources: [{ type: 'path', value: file }], problems: [], optionKinds: ['allow_once', 'reject_once'] });

/** Engine whose host answers with `answer` and counts the questions. */
function engine({ appId = 'app', userId, store, answer = { decision: 'deny' } }) {
  const asked = [];
  const e = createPermissionEngine({ appId, userId, profile: 'restricted', store, onRequest: async (view) => { asked.push(view); return typeof answer === 'function' ? answer(view) : answer; } });
  return { e, asked };
}

test('a persistent allow of one user is not used by another user, another app, another operation or another file', async () => {
  const d = setup();
  const store = createJsonFileRuleStore(d.file);
  const a = path.join(d.ws, 'a.md');
  const owner = engine({ userId: 'user-a', store, answer: { decision: 'allow', scope: 'persistent' } });
  assert.equal((await owner.e.evaluate(req('file.read', a))).decision, 'allow');
  await new Promise((r) => setImmediate(r));
  assert.equal(JSON.parse(fs.readFileSync(d.file, 'utf8')).rules.length, 1);

  // Same user, same app: reused without asking.
  const again = engine({ userId: 'user-a', store });
  assert.equal((await again.e.evaluate(req('file.read', a))).decision, 'allow');
  assert.equal(again.asked.length, 0);

  for (const [label, other, request] of [
    ['other user', engine({ userId: 'user-b', store }), req('file.read', a)],
    ['other app', engine({ appId: 'other-app', userId: 'user-a', store }), req('file.read', a)],
    ['other operation', engine({ userId: 'user-a', store }), req('file.write', a)],
    ['other file', engine({ userId: 'user-a', store }), req('file.read', path.join(d.ws, 'b.md'))],
  ]) {
    const r = await other.e.evaluate(request);
    assert.equal(r.decision, 'reject', label);
    assert.equal(other.asked.length, 1, `${label}: the host was asked instead of reusing the saved rule`);
  }
  assert.deepEqual((await engine({ userId: 'user-b', store }).e.listRules()), []);
});

test('a persistent exclusion of one user does not block another user', async () => {
  const d = setup();
  const store = createMemoryRuleStore();
  const a = path.join(d.ws, 'a.md');
  const blocker = engine({ userId: 'user-a', store, answer: { decision: 'deny', scope: 'persistent' } });
  await blocker.e.evaluate(req('file.read', a));
  const allowB = engine({ userId: 'user-b', store, answer: { decision: 'allow' } });
  assert.equal((await allowB.e.evaluate(req('file.read', a))).decision, 'allow');
  const againA = engine({ userId: 'user-a', store, answer: { decision: 'allow' } });
  const r = await againA.e.evaluate(req('file.read', a));
  assert.equal(r.decision, 'reject');
  assert.equal(againA.asked.length, 0, 'user A keeps the saved exclusion');
});

test('signed-in user switch inside one engine: saved and session decisions follow the current user', async () => {
  const d = setup();
  const store = createMemoryRuleStore();
  const a = path.join(d.ws, 'a.md');
  let current = 'user-a';
  const asked = [];
  let answer = { decision: 'allow', scope: 'persistent' };
  const e = createPermissionEngine({ appId: 'app', userId: () => current, profile: 'restricted', store, onRequest: async (view) => { asked.push(view); return answer; } });
  await e.evaluate(req('file.read', a), { sessionId: 's1' });
  answer = { decision: 'allow', scope: 'session' };
  await e.evaluate(req('file.write', a), { sessionId: 's1' });
  assert.equal(asked.length, 2);

  current = 'user-b';
  answer = { decision: 'deny' };
  assert.equal((await e.evaluate(req('file.read', a), { sessionId: 's1' })).decision, 'reject', 'saved rule of user A');
  assert.equal((await e.evaluate(req('file.write', a), { sessionId: 's1' })).decision, 'reject', 'session grant of user A');
  assert.equal(asked.length, 4);

  current = 'user-a';
  assert.equal((await e.evaluate(req('file.read', a), { sessionId: 's1' })).decision, 'allow');
  assert.equal((await e.evaluate(req('file.write', a), { sessionId: 's1' })).decision, 'allow');
  assert.equal(asked.length, 4, 'user A decisions are back without asking');
});

test('nobody signed in: persistent scope is not offered, nothing is saved and saved rules are not used', async () => {
  const d = setup();
  const store = createMemoryRuleStore([{ appId: 'app', userId: 'user-a', operation: 'file.read', resource: path.join(d.ws, 'a.md'), effect: 'allow' }]);
  const a = path.join(d.ws, 'a.md');
  const views = [];
  const e = createPermissionEngine({ appId: 'app', userId: () => null, profile: 'restricted', store, onRequest: async (view) => { views.push(view); return { decision: 'allow', scope: 'persistent' }; } });
  assert.equal((await e.evaluate(req('file.read', a))).decision, 'allow');
  assert.equal(views.length, 1, 'saved rule of user A is not used');
  assert.ok(!views[0].scopes.includes('persistent'));
  await new Promise((r) => setImmediate(r));
  assert.equal(store.list({}).length, 1, 'nothing new was saved');
  const throwing = createPermissionEngine({ appId: 'app', userId: () => { throw new Error('auth down'); }, profile: 'restricted', store, onRequest: async () => ({ decision: 'deny' }) });
  assert.equal((await throwing.evaluate(req('file.read', a))).decision, 'reject');
});

test('rule file entries without an application or user are ignored', async () => {
  const d = setup();
  const a = path.join(d.ws, 'a.md');
  fs.writeFileSync(d.file, JSON.stringify({ version: 1, rules: [
    { id: '1', operation: 'file.read', resource: a, effect: 'allow' },
    { id: '2', appId: 'app', operation: 'file.read', resource: a, effect: 'allow' },
    { id: '3', appId: 'app', userId: '', operation: 'file.read', resource: a, effect: 'allow' },
  ] }));
  const x = engine({ userId: 'default', store: createJsonFileRuleStore(d.file) });
  assert.equal((await x.e.evaluate(req('file.read', a))).decision, 'reject');
  assert.equal(x.asked.length, 1);
});
