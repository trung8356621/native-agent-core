'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { canonicalizePath, tryCanonicalize, isInside } = require('../../src/security/paths');
const { matchSensitive } = require('../../src/security/sensitive');

const WIN = process.platform === 'win32';
function tmp() { return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nac-paths-'))); }

// A fake Windows filesystem so Windows rules are tested on every platform.
function winFs(existing) {
  const set = new Set(existing.map((p) => p.toLowerCase()));
  return {
    platform: 'win32',
    exists: (p) => set.has(p.toLowerCase()),
    realpath: (p) => existing.find((e) => e.toLowerCase() === p.toLowerCase()) || p,
  };
}

test('relative paths and traversal resolve against the session directory', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'ws', 'sub'), { recursive: true });
  const ws = path.join(root, 'ws');
  assert.equal(canonicalizePath('sub/../a.txt', { cwd: ws }), path.join(ws, 'a.txt'));
  assert.equal(canonicalizePath('../outside.txt', { cwd: ws }), path.join(root, 'outside.txt'));
  assert.equal(isInside(ws, canonicalizePath('../outside.txt', { cwd: ws })), false);
  assert.equal(isInside(ws, canonicalizePath('./sub/new/file.txt', { cwd: ws })), true, 'nonexistent write target');
  assert.equal(tryCanonicalize('a.txt').ok, false, 'relative path without base');
  assert.equal(tryCanonicalize('').ok, false);
  assert.equal(tryCanonicalize('a\0b', { cwd: ws }).ok, false);
});

test('prefix tricks are not treated as containment', () => {
  const root = tmp();
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws);
  fs.mkdirSync(path.join(root, 'ws-evil'));
  assert.equal(isInside(ws, canonicalizePath(path.join(root, 'ws-evil', 'x.txt'))), false);
  assert.equal(isInside(ws, ws), true);
});

test('symlinks and junctions are resolved before comparison', (t) => {
  const root = tmp();
  const ws = path.join(root, 'ws');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(ws);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
  try {
    fs.symlinkSync(outside, path.join(ws, 'link'), WIN ? 'junction' : 'dir');
  } catch (err) {
    t.skip(`cannot create link: ${err.code}`);
    return;
  }
  const resolved = canonicalizePath('link/secret.txt', { cwd: ws });
  assert.equal(resolved, path.join(outside, 'secret.txt'));
  assert.equal(isInside(ws, resolved), false);
  const created = canonicalizePath('link/new.txt', { cwd: ws });
  assert.equal(isInside(ws, created), false, 'a nonexistent file under a junction resolves through the junction');
});

test('Windows: case-insensitive containment, device paths, ADS, UNC, reserved names, trailing dots', () => {
  const fsw = winFs(['C:\\', 'C:\\Work', 'C:\\Work\\Repo']);
  const o = { ...fsw, cwd: 'C:\\Work\\Repo' };
  assert.equal(canonicalizePath('c:/work/repo/A.txt', o), 'C:\\Work\\Repo\\A.txt');
  assert.equal(isInside('C:\\Work\\Repo', 'c:\\work\\REPO\\a.txt', 'win32'), true);
  assert.equal(canonicalizePath('\\\\?\\C:\\Work\\Repo\\a.txt', o), 'C:\\Work\\Repo\\a.txt', 'long path prefix is an alias');
  for (const [p, code] of [
    ['\\\\.\\PhysicalDrive0', 'DEVICE_PATH'],
    ['\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\x', 'DEVICE_PATH'],
    ['\\\\.\\pipe\\x', 'DEVICE_PATH'],
    ['C:\\Work\\Repo\\file.txt:secret', 'ALTERNATE_STREAM'],
    ['C:\\Work\\Repo\\file.txt::$DATA', 'ALTERNATE_STREAM'],
    ['\\\\server\\share\\x.txt', 'UNC_PATH'],
    ['\\\\?\\UNC\\server\\share\\x', 'UNC_PATH'],
    ['C:\\Work\\Repo\\NUL', 'DEVICE_PATH'],
    ['C:\\Work\\Repo\\con.txt', 'DEVICE_PATH'],
    ['C:\\Work\\Repo\\COM1', 'DEVICE_PATH'],
    ['C:\\Work\\Repo\\.env.', 'AMBIGUOUS_PATH'],
    ['C:\\Work\\Repo\\secret ', 'AMBIGUOUS_PATH'],
    ['C:relative.txt', 'AMBIGUOUS_PATH'],
    ['C:\\Work\\Repo\\PROGRA~1\\x', 'AMBIGUOUS_PATH'],
  ]) {
    const r = tryCanonicalize(p, o);
    assert.equal(r.ok, false, p);
    assert.equal(r.code, code, `${p}: ${r.code}`);
  }
});

test('sensitive defaults match canonical paths at any depth and case', () => {
  for (const p of [
    '/home/u/project/.env', 'C:\\Work\\Repo\\.ENV', '/w/.env.production', '/home/u/.ssh/config', '/home/u/.ssh/id_ed25519',
    '/home/u/.aws/credentials', '/w/certs/server.pem', '/w/keys/app.key', '/w/a.pfx', '/home/u/.config/gcloud/application_default_credentials.json',
    'C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies', '/home/u/.mozilla/firefox/profiles/x/logins.json',
    '/home/u/.local/share/opencode/auth.json', '/home/u/.codex/auth.json', '/w/.git-credentials', '/home/u/.netrc', '/w/.npmrc',
    '/etc/shadow', 'C:\\Windows\\System32\\config\\SAM', '/w/service-account-prod.json', '/w/terraform.tfstate',
  ]) assert.ok(matchSensitive(p), p);
  for (const p of ['/w/src/index.js', '/w/README.md', '/w/environment.ts', '/w/docs/env.md', '/w/.envoy/config.yml']) assert.equal(matchSensitive(p), null, p);
  assert.ok(matchSensitive('/w/app/settings.local.json', { names: ['settings.local.json'] }), 'consumer extension');
  assert.ok(matchSensitive('/w/private/notes.md', { paths: ['/w/private'] }));
  assert.equal(matchSensitive('/w/privateer/notes.md', { paths: ['/w/private'] }), null, 'path exclusion is not a string prefix');
});
