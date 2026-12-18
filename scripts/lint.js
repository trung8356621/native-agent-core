'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const files = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.js')) files.push(full);
  }
}
walk(path.join(root, 'src'));
walk(path.join(root, 'tests'));
walk(path.join(root, 'scripts'));

let failed = false;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    failed = true;
    process.stderr.write(result.stderr || `${file} failed syntax check\n`);
  }
}
const src = fs.readFileSync(path.join(root, 'src', 'index.js'), 'utf8') + fs.readFileSync(path.join(root, 'src', 'core', 'agent.js'), 'utf8');
if (/require\(['"]electron['"]\)/.test(src)) {
  failed = true;
  process.stderr.write('generic core must not import electron\n');
}
// The Skill Engine treats upstream content as data: it must never spawn processes or import Electron.
const skillsDir = path.join(root, 'src', 'skills');
for (const name of fs.readdirSync(skillsDir)) {
  const text = fs.readFileSync(path.join(skillsDir, name), 'utf8');
  if (/require\(['"](node:)?(child_process|vm|worker_threads|electron)['"]\)|\beval\(|new Function\(/.test(text)) {
    failed = true;
    process.stderr.write(`src/skills/${name} must not execute code or import electron\n`);
  }
}
// The permission engine is decision logic only: no processes, no Electron, no dynamic code.
const securityDir = path.join(root, 'src', 'security');
for (const name of fs.readdirSync(securityDir)) {
  const text = fs.readFileSync(path.join(securityDir, name), 'utf8');
  if (/require\(['"](node:)?(child_process|vm|worker_threads|electron)['"]\)|\beval\(|new Function\(/.test(text)) {
    failed = true;
    process.stderr.write(`src/security/${name} must not execute code or import electron\n`);
  }
}
// Persistent provider-side decisions are never selected: no code path may pick allow_always / reject_always.
for (const file of files.filter((f) => f.includes(`${path.sep}src${path.sep}`))) {
  const text = fs.readFileSync(file, 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
  if (/['"](allow_always|reject_always)['"]/.test(text)) {
    failed = true;
    process.stderr.write(`${path.relative(root, file)} must not select persistent provider permission options\n`);
  }
}
// Provider authentication: one process launcher (cli-runner), hidden and shell-free; no Electron; no bypass flags.
const authFiles = files.filter((f) => f.includes(`${path.sep}src${path.sep}auth${path.sep}`));
for (const file of authFiles) {
  const rel = path.relative(root, file);
  const text = fs.readFileSync(file, 'utf8');
  if (/require\(['"]electron['"]\)/.test(text)) { failed = true; process.stderr.write(`${rel} must not import electron\n`); }
  if (/shell:\s*true|windowsHide:\s*false|dangerously-skip-permissions/.test(text)) { failed = true; process.stderr.write(`${rel} must keep provider processes hidden, shell-free and permission-checked\n`); }
  if (!/cli-runner\.js$/.test(file) && /require\(['"](node:)?child_process['"]\)/.test(text)) { failed = true; process.stderr.write(`${rel} must start processes through cli-runner\n`); }
}
if (failed) process.exit(1);
console.log(`lint ok: ${files.length} files`);
