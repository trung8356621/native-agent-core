#!/usr/bin/env node
'use strict';

/**
 * Public API compatibility check.
 *
 *   node scripts/compat-check.js                 compare the package with every supported baseline (CI)
 *   node scripts/compat-check.js --package <dir> compare an installed copy (e.g. node_modules/<pkg>)
 *   node scripts/compat-check.js --write-candidate  write compat/candidate.json for review (never a baseline)
 *
 * A baseline is accepted only by a reviewed commit that copies a candidate into compat/baselines/ and lists it in
 * compat/supported.json together with an entry in compat/CHANGES.md. This script never writes a baseline, so a
 * breaking change cannot be hidden by regenerating it.
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
const pkgIndex = args.indexOf('--package');
const pkgDir = pkgIndex >= 0 ? path.resolve(args[pkgIndex + 1]) : root;

const api = require(pkgDir);
const { snapshotPublicApi, compareSnapshots } = require(path.join(pkgDir, 'src', 'compat'));
const current = snapshotPublicApi(api, { requireDeep: (rel) => require(path.join(pkgDir, rel)) });

if (args.includes('--write-candidate')) {
  const out = path.join(root, 'compat', 'candidate.json');
  fs.writeFileSync(out, JSON.stringify(current, null, 2) + '\n');
  console.log(`candidate written: ${path.relative(root, out)} (review it; copying it into compat/baselines/ is a manual, reviewed change)`);
  process.exit(0);
}

const supported = JSON.parse(fs.readFileSync(path.join(root, 'compat', 'supported.json'), 'utf8'));
let failed = false;
for (const entry of supported.baselines) {
  const baseline = JSON.parse(fs.readFileSync(path.join(root, 'compat', 'baselines', entry.file), 'utf8'));
  const r = compareSnapshots(baseline, current);
  console.log(`baseline ${entry.file} (contract ${baseline.contract}): ${r.compatible ? 'compatible' : 'BREAKING'}; ${r.additions.length} additive change(s)`);
  for (const b of r.breaking) console.log(`  BREAKING ${b}`);
  if (args.includes('--verbose')) for (const a of r.additions) console.log(`  + ${a}`);
  if (!r.compatible) failed = true;
}
if (failed) {
  console.error('\nPublic API compatibility check failed. Restore the removed/changed contract, or introduce a new contract version (see docs/COMPATIBILITY.md).');
  process.exit(1);
}
