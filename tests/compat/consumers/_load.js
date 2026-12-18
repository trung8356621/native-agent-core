'use strict';

/**
 * Loads the library exactly as a consumer does: by package root (NAC_PACKAGE = an installed copy, e.g.
 * <app>/node_modules/@trung8356621/native-agent-core). Fixtures use public exports only.
 */
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const pkgDir = process.env.NAC_PACKAGE ? path.resolve(process.env.NAC_PACKAGE) : path.join(__dirname, '..', '..', '..');
const nac = require(pkgDir);
const fakeAgent = path.join(__dirname, '..', '..', '..', 'examples', 'shared', 'fake-acp-agent.js');

function workspace(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `nac-compat-${name}-`));
}

function check(cond, message) {
  if (!cond) { const e = new Error(`contract: ${message}`); e.contract = true; throw e; }
}

function done(name) {
  console.log(`PASS ${name}`);
}

module.exports = { nac, pkgDir, fakeAgent, workspace, check, done };
