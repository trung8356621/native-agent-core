'use strict';

/**
 * Provider security test double for the `mock-acp` provider: private job directory and cleanup like
 * a real provider, with verification controlled by the environment (MOCK_SECURITY_FAIL=1). Used by
 * tests and examples; it is not a real model and gives no security guarantee.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MOCK_SECURITY_LIMITATIONS = Object.freeze(['Mock provider for tests and examples; it runs no model and has no tools of its own.']);

function createMockJob({ profile, workspace = null, baseDir = null, appId = 'app', mockAgentPath, env = {} }) {
  const id = `job-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const root = path.join(path.resolve(baseDir || path.join(os.tmpdir(), 'native-agent-core-jobs', appId)), id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, '.native-agent-core-job'), `${JSON.stringify({ id, profile })}\n`);
  let cwd;
  if (profile === 'skill-porting' || !workspace) {
    cwd = path.join(root, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });
  } else {
    cwd = path.resolve(workspace);
    fs.mkdirSync(cwd, { recursive: true });
  }
  let cleaned = false;
  return {
    id, root, cwd, profile, env,
    runtime: { command: process.execPath, args: [mockAgentPath], cwd, env: { ...env, FAKE_JOB_ROOT: root } },
    privateWorkspace: cwd.startsWith(root),
    async verify() {
      const fail = process.env.MOCK_SECURITY_FAIL === '1';
      return { provider: 'mock-acp', profile, version: 'mock', checkedAt: new Date().toISOString(), agents: 1, verified: !fail, problems: fail ? ['mock verification failure'] : [] };
    },
    async inspectState() {
      const marker = path.join(root, 'state-changed');
      if (fs.existsSync(marker)) return { verified: false, status: 'changed', counts: { automation: 1 }, problems: ['provider database has 1 automation row(s)'] };
      let executed;
      try { executed = fs.readFileSync(path.join(root, 'executed.log'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); } catch { executed = undefined; }
      return { verified: true, status: 'clean', counts: {}, problems: [], executed };
    },
    async cleanup() {
      if (cleaned) return { removed: true, root };
      for (let i = 0; i < 10; i++) {
        try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); cleaned = true; return { removed: true, root }; } catch (err) {
          if (i === 9) return { removed: false, root, error: err.code || err.message };
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      return { removed: false, root };
    },
  };
}

module.exports = { createMockJob, MOCK_SECURITY_LIMITATIONS };
