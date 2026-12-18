#!/usr/bin/env node
'use strict';

/**
 * Simulated provider CLI for tests and UI simulation. Not an AI provider and not a real sign-in.
 * State lives in MOCK_AUTH_HOME/state.json. MOCK_AUTH_SCENARIO selects behaviour:
 *   ok (default) | slow | never (login never completes) | unexpected_prompt | fail | expired | quota | unauthenticated
 * Usage: mock-cli.js --version | status | login <browser|device> | logout | models | usage
 */
const fs = require('node:fs');
const path = require('node:path');

const home = process.env.MOCK_AUTH_HOME || path.join(process.cwd(), '.mock-auth');
const scenario = process.env.MOCK_AUTH_SCENARIO || 'ok';
const delay = Number(process.env.MOCK_AUTH_DELAY_MS || 300);
const file = path.join(home, 'state.json');

function read() {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { signedIn: false }; }
}
function write(state) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state));
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === '--version') { console.log(process.env.MOCK_AUTH_VERSION || 'mock-cli 1.0.0'); process.exit(0); }
if (cmd === 'status') {
  const s = read();
  if (scenario === 'expired' && s.signedIn) { console.log('Session expired. Sign in again.'); process.exit(2); }
  if (s.signedIn) { console.log(`Signed in as ${s.account || 'user@example.test'} (Mock OAuth).`); process.exit(0); }
  console.log('Not signed in.');
  process.exit(1);
}
if (cmd === 'logout') { write({ signedIn: false }); console.log('Signed out.'); process.exit(0); }
if (cmd === 'models') { console.log('mock-small\tMock Small'); console.log('mock-large\tMock Large'); process.exit(0); }
if (cmd === 'usage') {
  const exhausted = scenario === 'quota';
  console.log(JSON.stringify({ command: { data: { groups: [{ name: 'Mock Models', buckets: [
    { id: 'mock-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: exhausted ? 0 : 0.5, reset_time: '2030-01-01T00:00:00Z' },
  ] }] } } }));
  process.exit(0);
}
if (cmd === 'login') {
  console.log('Starting authorization');
  if (scenario === 'unexpected_prompt') {
    console.log('Select an option:');
    console.log('1. Use an API key');
    setTimeout(() => process.exit(1), 30000);
    return;
  }
  if (arg === 'device') {
    console.log('Enter code: MOCK-1234');
    console.log('https://example.test/device?user_code=MOCK-1234');
  } else {
    console.log('If your browser did not open, visit:');
    console.log('https://example.test/oauth/authorize?state=abc&code_challenge=xyz');
  }
  console.log('Waiting for authorization...');
  if (scenario === 'never') { setInterval(() => {}, 1000); return; }
  setTimeout(() => {
    if (scenario === 'fail') { console.error('Error: authorization denied'); process.exit(3); }
    write({ signedIn: true, account: 'user@example.test' });
    console.log('Signed in.');
    process.exit(0);
  }, scenario === 'slow' ? delay * 10 : delay);
  return;
}
console.error(`unknown command: ${cmd}`);
process.exit(64);
