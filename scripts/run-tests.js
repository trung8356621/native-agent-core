'use strict';

// Cross-platform test launcher: expands the test globs itself, because cmd.exe (npm scripts on Windows) and
// Node.js 20's `--test` do not expand them. Usage: node scripts/run-tests.js [dir ...]
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const dirs = process.argv.slice(2).length ? process.argv.slice(2) : ['tests', 'tests/skills', 'tests/security', 'tests/auth', 'tests/compat'];
const files = dirs.flatMap((dir) => {
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join(dir, f));
});
if (!files.length) { console.error('no test files found'); process.exit(1); }
if (!process.env.GITHUB_ACTIONS) {
  const r = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' });
  process.exit(r.status === null ? 1 : r.status);
}
// On GitHub Actions, also turn each failing test into a workflow annotation (readable without log access).
const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
process.stdout.write(r.stdout || '');
process.stderr.write(r.stderr || '');
const lines = (r.stdout || '').split(/\r?\n/);
let count = 0;
lines.forEach((line, i) => {
  const m = /^\s*not ok \d+ - (.*)$/.exec(line);
  if (!m || count >= 20) return;
  const detail = lines.slice(i + 1, i + 30).filter((l) => /error:|message:|expected|actual|code:|location:|failureType/.test(l)).slice(0, 8).map((l) => l.trim()).join(' | ');
  count += 1;
  console.log(`::error title=test failed::${m[1].replace(/[\r\n]/g, ' ')} :: ${detail.replace(/%/g, '%25').slice(0, 900)}`);
});
process.exit(r.status === null ? 1 : r.status);
