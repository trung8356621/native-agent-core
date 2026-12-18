'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const api = require('../..');
const { snapshotPublicApi, compareSnapshots } = require('../../src/compat');

const root = path.join(__dirname, '..', '..');

test('public API matches every supported baseline (additive changes only)', () => {
  const out = execFileSync(process.execPath, [path.join(root, 'scripts', 'compat-check.js')], { encoding: 'utf8' });
  assert.match(out, /compatible/);
  assert.doesNotMatch(out, /BREAKING/);
});

test('compare detects removals, kind changes and removed constant values', () => {
  const base = snapshotPublicApi(api, { requireDeep: (rel) => require(path.join(root, rel)) });
  const broken = JSON.parse(JSON.stringify(base));
  delete broken.exports.createAgent;
  broken.exports.EVENT_TYPES = { kind: 'object' };
  broken.classes.NativeAgent = broken.classes.NativeAgent.filter((m) => m !== 'createSession');
  broken.constants.ERROR_CODES = broken.constants.ERROR_CODES.filter((v) => !v.startsWith('AUTH_REQUIRED='));
  const r = compareSnapshots(base, broken);
  assert.equal(r.compatible, false);
  assert.ok(r.breaking.includes('export removed: createAgent'));
  assert.ok(r.breaking.some((b) => b.startsWith('export EVENT_TYPES changed kind')));
  assert.ok(r.breaking.includes('method removed: NativeAgent.createSession'));
  assert.ok(r.breaking.some((b) => b.includes('ERROR_CODES AUTH_REQUIRED=auth_required')));
  const added = JSON.parse(JSON.stringify(base));
  added.exports.newThing = { kind: 'function' };
  assert.equal(compareSnapshots(base, added).compatible, true);
});

for (const fixture of ['generic-node', 'seo-style', 'rpa-style']) {
  test(`consumer fixture: ${fixture}`, () => {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'consumers', `${fixture}.js`)], { encoding: 'utf8', timeout: 120000 });
    assert.match(out, new RegExp(`PASS ${fixture}`));
  });
}
