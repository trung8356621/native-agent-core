'use strict';

/**
 * Helpers shared by provider security jobs (OpenCode, Antigravity): job directories, markers,
 * stale-job sweeping, tree removal and environment allowlisting. Provider-specific behavior lives
 * in each provider's security module.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const JOB_MARKER = '.native-agent-core-job';

/** Base environment variables any provider process may need. Everything else is dropped unless a provider adds it. */
const BASE_ENV_ALLOWLIST = Object.freeze([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'SYSTEMDRIVE', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER', 'OS', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
]);

function jobsRoot(baseDir, appId) {
  return path.resolve(baseDir || path.join(os.tmpdir(), 'native-agent-core-jobs', appId || 'app'));
}

/** Create a new marked job directory and return { id, root }. */
function createJobDir({ baseDir = null, appId = 'app', profile, provider }) {
  const id = `job-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const root = path.join(jobsRoot(baseDir, appId), id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, JOB_MARKER), `${JSON.stringify({ id, provider, profile, createdAt: new Date().toISOString(), pid: process.pid })}\n`);
  return { id, root };
}

/** Copy allowlisted variables (case-insensitive on names; PATH keeps the Windows spelling). */
function filterEnv(source = process.env, allowlist = BASE_ENV_ALLOWLIST) {
  const env = {};
  const wanted = new Set(allowlist.map((k) => k.toUpperCase()));
  for (const [k, v] of Object.entries(source || {})) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (wanted.has(upper)) env[upper === 'PATH' && process.platform === 'win32' ? 'Path' : k] = v;
    else if (/^(http|https|no)_proxy$/.test(k)) env[k] = v;
  }
  return env;
}

/** Remove a job tree after its process stopped. Retries while Windows releases handles. */
async function removeTree(root, { attempts = 10, delayMs = 300 } = {}) {
  for (let i = 0; i < attempts; i++) {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
      return { removed: true, root };
    } catch (err) {
      if (i === attempts - 1) return { removed: false, root, error: err.code || err.message };
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return { removed: false, root };
}

/** Remove job directories left by a crashed process (older than maxAgeMs and marked as jobs). */
function sweepStaleJobs({ baseDir = null, appId = 'app', maxAgeMs = 6 * 3600 * 1000, now = Date.now() } = {}) {
  const root = jobsRoot(baseDir, appId);
  const removed = [];
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return removed; }
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith('job-')) continue;
    const dir = path.join(root, e.name);
    try {
      const st = fs.statSync(path.join(dir, JOB_MARKER));
      if (now - st.mtimeMs < maxAgeMs) continue;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      removed.push(e.name);
    } catch { /* not a job dir or still locked */ }
  }
  return removed;
}

function sha256File(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; }
}

module.exports = { JOB_MARKER, BASE_ENV_ALLOWLIST, jobsRoot, createJobDir, filterEnv, removeTree, sweepStaleJobs, sha256File };
