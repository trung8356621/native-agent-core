'use strict';

// Windows: a workspace given as an 8.3 short path (e.g. C:\Users\RUNNER~1\... from os.tmpdir() on CI) must not make
// Core's own runtime files look like an unexpected workspace change in secured turns.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createAgent, createPermissionEngine } = require('../..');

function shortPath(dir) {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${dir.replace(/'/g, "''")}').ShortPath`], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    return out.trim() || null;
  } catch { return null; }
}

test('secured turn with an 8.3 short-path workspace stays trusted', { skip: process.platform !== 'win32' && 'Windows only' }, async (t) => {
  const long = fs.mkdtempSync(path.join(os.tmpdir(), 'nac-long-workspace-name-'));
  const short = shortPath(long);
  if (!short || short.toLowerCase() === long.toLowerCase()) { t.skip('8.3 short names are not available on this volume'); return; }
  fs.writeFileSync(path.join(long, 'notes.md'), 'notes');
  const real = fs.realpathSync.native(long);
  const engine = createPermissionEngine({
    appId: 'short-path', profile: 'restricted',
    rules: [{ effect: 'allow', operations: ['file.read'], resources: [`${real}/**`] }],
    onRequest: async () => ({ decision: 'deny', scope: 'once' }),
  });
  const agent = createAgent({ appId: 'short-path', provider: 'mock-acp', workspace: short, mockAgentPath: path.join(__dirname, '..', '..', 'examples', 'shared', 'fake-acp-agent.js'), permissions: engine });
  const session = await agent.createSession({ profile: 'restricted' });
  try {
    const r = await session.run({ prompt: `CANARY_READ path=${path.join(real, 'notes.md')}` });
    assert.equal(r.status, 'completed');
    assert.equal(r.security.trusted, true);
    assert.deepEqual(r.security.filesystem.changes, []);
  } finally {
    await session.close();
    await agent.shutdown();
  }
});
