'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { skills } = require('../../src/index');
const { safeRelativePath } = require('../../src/skills/util');
const { tmp, copyFixture, fakeGithub, fixtureRepo, FAKE_GITHUB_TOKEN } = require('./helpers');

const { parseGithubSource, importGithubSource, importLocalSource } = skills;

test('GitHub source parsing accepts common forms and rejects unsafe ones', () => {
  assert.deepEqual(parseGithubSource('owner/repo'), { owner: 'owner', repo: 'repo', repository: 'owner/repo', url: 'https://github.com/owner/repo', ref: null, paths: [''] });
  const tree = parseGithubSource('https://github.com/owner/repo/tree/v1.2.0/skills/alpha');
  assert.equal(tree.ref, 'v1.2.0');
  assert.deepEqual(tree.paths, ['skills/alpha']);
  const blob = parseGithubSource('https://github.com/owner/repo/blob/main/skills/alpha/SKILL.md');
  assert.deepEqual(blob.paths, ['skills/alpha/SKILL.md']);
  assert.equal(parseGithubSource('github:owner/repo#main').ref, 'main');
  assert.equal(parseGithubSource('https://github.com/owner/repo.git').repository, 'owner/repo');
  const sha = 'a'.repeat(40);
  assert.equal(parseGithubSource({ repository: 'owner/repo', commit: sha }).ref, sha);
  assert.deepEqual(parseGithubSource({ repository: 'owner/repo', paths: ['skills/a', 'skills/b'] }).paths, ['skills/a', 'skills/b']);

  // Credentials in URLs are dropped and never echoed.
  const withToken = parseGithubSource(`https://x-access-token:${FAKE_GITHUB_TOKEN}@github.com/owner/repo`);
  assert.equal(withToken.url, 'https://github.com/owner/repo');
  assert.equal(JSON.stringify(withToken).includes(FAKE_GITHUB_TOKEN), false);

  for (const bad of ['', 'owner', 'owner/repo/extra', 'https://gitlab.com/owner/repo', '../repo', 'owner/..']) {
    assert.throws(() => parseGithubSource(bad), (err) => err.code === 'SOURCE_INVALID', bad);
  }
  assert.throws(() => parseGithubSource({ repository: 'owner/repo', ref: '../../etc' }), (err) => err.code === 'SOURCE_INVALID');
  assert.throws(() => parseGithubSource({ repository: 'owner/repo', path: '../outside' }), (err) => err.code === 'PATH_UNSAFE');
});

test('path traversal helpers reject absolute, drive and parent paths', () => {
  for (const bad of ['../a', 'a/../../b', '/etc/passwd', 'C:\\Windows', 'a\\..\\..\\b', 'a\0b', '//server/share']) {
    assert.throws(() => safeRelativePath(bad), (err) => err.code === 'PATH_UNSAFE', bad);
  }
  assert.equal(safeRelativePath('./skills//alpha/'), 'skills/alpha');
});

test('GitHub import resolves an immutable commit, hashes files and detects license', async () => {
  const { repo, sha } = fixtureRepo();
  const fetchImpl = fakeGithub({ 'acme/skills': repo });
  const events = [];
  const snap = await importGithubSource({ repository: 'acme/skills', ref: 'main', fetchImpl, onProgress: (e) => events.push(e.stage) });
  assert.equal(snap.commitSha, sha);
  assert.equal(snap.ref, 'main');
  assert.equal(snap.repository, 'acme/skills');
  assert.match(snap.manifestHash, /^[0-9a-f]{64}$/);
  assert.equal(snap.license.spdx, 'MIT');
  assert.deepEqual(snap.authors, ['Example Skill Authors']);
  const md = snap.files.find((f) => f.path === 'skills/alpha/SKILL.md');
  assert.match(md.sha256, /^[0-9a-f]{64}$/);
  assert.ok(md.contentIncluded);
  // Scripts are listed but not downloaded, never executed.
  const script = snap.files.find((f) => f.path === 'scripts/run.py');
  assert.equal(script.category, 'script');
  assert.equal(script.contentIncluded, false);
  assert.equal(snap.contents['scripts/run.py'], undefined);
  assert.ok(!fetchImpl.calls.some((c) => c.url.includes('scripts/run.py')));
  assert.ok(snap.warnings.some((w) => w.code === 'scripts_not_executed'));
  assert.ok(events.includes('resolve') && events.includes('tree') && events.includes('download'));
  // Manual redirect handling is requested for every call.
  assert.ok(fetchImpl.calls.every((c) => c.redirect === 'manual'));
  // Same source and commit gives the same snapshot id and manifest.
  const again = await importGithubSource({ repository: 'acme/skills', ref: 'main', fetchImpl });
  assert.equal(again.id, snap.id);
  assert.equal(again.manifestHash, snap.manifestHash);
});

test('GitHub subdirectory import reads only the selected scope plus governing license', async () => {
  const { repo } = fixtureRepo();
  const fetchImpl = fakeGithub({ 'acme/skills': repo });
  const snap = await importGithubSource({ repository: 'acme/skills', path: 'skills/alpha', fetchImpl });
  const paths = snap.files.map((f) => f.path);
  assert.ok(paths.every((p) => p.startsWith('skills/alpha/') || p === 'LICENSE'), paths.join(','));
  assert.equal(snap.files.find((f) => f.path === 'LICENSE').outsideScope, true);
  assert.equal(snap.license.spdx, 'MIT');
  assert.ok(!fetchImpl.calls.some((c) => c.url.includes('/skills/beta/')));
});

test('auth adapter headers are sent but never stored in the snapshot', async () => {
  const { repo } = fixtureRepo();
  const fetchImpl = fakeGithub({ 'acme/skills': repo });
  const snap = await importGithubSource({
    repository: 'acme/skills',
    fetchImpl,
    auth: { getHeaders: ({ host }) => (host === 'api.github.com' || host === 'raw.githubusercontent.com' ? { Authorization: `Bearer ${FAKE_GITHUB_TOKEN}` } : {}) },
  });
  assert.ok(fetchImpl.calls.every((c) => c.headers.authorization === `Bearer ${FAKE_GITHUB_TOKEN}`));
  const serialized = JSON.stringify({ ...snap, contents: {} });
  assert.equal(serialized.includes(FAKE_GITHUB_TOKEN), false);
});

test('rate limit, redirects, size limits, file count, tampering and unsafe tree entries', async () => {
  const { repo } = fixtureRepo();
  await assert.rejects(importGithubSource({ repository: 'acme/skills', fetchImpl: fakeGithub({ 'acme/skills': repo }, { rateLimited: true }) }), (err) => {
    assert.equal(err.code, 'RATE_LIMITED');
    assert.equal(err.details.resetAt, new Date(1900000000 * 1000).toISOString());
    return true;
  });
  await assert.rejects(importGithubSource({ repository: 'acme/skills', fetchImpl: fakeGithub({ 'acme/skills': repo }, { redirectTo: 'https://evil.example/x' }) }), (err) => err.code === 'REDIRECT_BLOCKED');
  await assert.rejects(importGithubSource({ repository: 'acme/missing', fetchImpl: fakeGithub({}) }), (err) => err.code === 'SOURCE_NOT_FOUND');
  await assert.rejects(importGithubSource({ repository: 'acme/skills', fetchImpl: fakeGithub({ 'acme/skills': repo }, { offline: true }) }), (err) => err.code === 'NETWORK_ERROR');
  await assert.rejects(importGithubSource({ repository: 'acme/skills', fetchImpl: fakeGithub({ 'acme/skills': repo }), limits: { maxFiles: 3 } }), (err) => err.code === 'SOURCE_TOO_MANY_FILES');
  await assert.rejects(importGithubSource({ repository: 'acme/skills', fetchImpl: fakeGithub({ 'acme/skills': repo }), limits: { maxTotalBytes: 500 } }), (err) => err.code === 'SOURCE_TOO_LARGE');
  await assert.rejects(importGithubSource({ repository: 'acme/skills', fetchImpl: fakeGithub({ 'acme/skills': repo }, { truncated: true }) }), (err) => err.code === 'SOURCE_TOO_LARGE');
  await assert.rejects(importGithubSource({ repository: 'acme/skills', fetchImpl: fakeGithub({ 'acme/skills': repo }, { corrupt: 'README.md' }) }), (err) => err.code === 'NETWORK_ERROR' && /Integrity/.test(err.message));
  await assert.rejects(importGithubSource({ repository: 'acme/skills', fetchImpl: fakeGithub({ 'acme/skills': repo }, { delayMs: 200 }), limits: { requestTimeoutMs: 20 } }), (err) => err.code === 'TIMEOUT');

  const small = await importGithubSource({ repository: 'acme/skills', fetchImpl: fakeGithub({ 'acme/skills': repo }), limits: { maxFileBytes: 200 } });
  assert.ok(small.skipped.some((s) => s.reason === 'file_too_large'));

  const hostile = await importGithubSource({
    repository: 'acme/skills',
    fetchImpl: fakeGithub({ 'acme/skills': repo }, {
      extraTreeEntries: [
        { path: '../../etc/passwd', mode: '100644', type: 'blob', sha: 'b'.repeat(40), size: 10 },
        { path: 'skills/alpha/link.md', mode: '120000', type: 'blob', sha: 'c'.repeat(40), size: 10 },
        { path: 'vendor/sub', mode: '160000', type: 'commit', sha: 'd'.repeat(40) },
      ],
    }),
  });
  assert.ok(hostile.skipped.some((s) => s.reason === 'unsafe_path'));
  assert.ok(hostile.skipped.some((s) => s.path === 'skills/alpha/link.md' && s.reason === 'symlink'));
  assert.ok(hostile.skipped.some((s) => s.path === 'vendor/sub' && s.reason === 'submodule'));
  assert.ok(!hostile.files.some((f) => f.path.includes('..')));

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(importGithubSource({ repository: 'acme/skills', fetchImpl: fakeGithub({ 'acme/skills': repo }), signal: controller.signal }), (err) => err.code === 'CANCELLED');
});

test('local folder import, single SKILL.md import and symlink escape', async () => {
  const dir = copyFixture();
  const snap = await importLocalSource({ path: dir });
  assert.equal(snap.kind, 'local');
  assert.equal(snap.commitSha, null);
  assert.ok(snap.files.some((f) => f.path === 'skills/beta/nested/SKILL.md'));
  assert.equal(snap.contents['scripts/run.py'], undefined);
  assert.equal(snap.license.spdx, 'MIT');

  const single = await importLocalSource({ path: path.join(dir, 'skills', 'alpha', 'SKILL.md') });
  assert.deepEqual(single.files.map((f) => f.path), ['SKILL.md']);

  await assert.rejects(importLocalSource({ path: path.join(dir, 'scripts', 'run.py') }), (err) => err.code === 'SOURCE_INVALID');
  await assert.rejects(importLocalSource({ path: path.join(dir, 'nope') }), (err) => err.code === 'SOURCE_NOT_FOUND');

  // A symlink that points outside the root is skipped (when the OS lets us create one).
  const outside = tmp('nac-outside-');
  fs.writeFileSync(path.join(outside, 'secret.md'), '# outside');
  let linked = false;
  try { fs.symlinkSync(path.join(outside, 'secret.md'), path.join(dir, 'skills', 'alpha', 'escape.md')); linked = true; } catch { /* Windows without symlink rights */ }
  try { fs.symlinkSync(outside, path.join(dir, 'skills', 'alpha', 'escape-dir'), 'junction'); linked = true; } catch { /* not supported */ }
  const again = await importLocalSource({ path: dir });
  if (linked) assert.ok(again.skipped.some((s) => s.reason === 'symlink'));
  assert.ok(!Object.values(again.contents).some((c) => c === '# outside'));
});
