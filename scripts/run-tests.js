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
const r = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
