'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { INSTALLATION, AUTHENTICATION } = require('../states');
const { runToEnd } = require('../cli-runner');

/** `opencode v2.5.1`, `codex-cli 0.178.0`, `1.6.0` → `2.5.1` / `0.178.0` / `1.6.0`. */
function normalizeVersion(raw) {
  const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/.exec(String(raw || ''));
  return m ? m[1] : null;
}

function compareVersions(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = String(b).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] === undefined ? 0 : pa[i];
    const y = pb[i] === undefined ? 0 : pb[i];
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

/**
 * Installation view of a detected CLI. `compatibility`: 'tested' (exact tested version), 'untested' (newer or
 * unlisted, allowed for sign-in but secured profiles stay pinned) or 'incompatible' (below the minimum).
 */
function installationView({ binary, rawVersion, testedVersions = [], minVersion = null }) {
  if (!binary) return { status: INSTALLATION.NOT_INSTALLED, version: null, binary: null, compatibility: 'unknown', testedVersions };
  const version = normalizeVersion(rawVersion);
  if (!version) return { status: INSTALLATION.UNKNOWN, version: null, rawVersion: rawVersion || null, binary, compatibility: 'unknown', testedVersions };
  if (minVersion && compareVersions(version, minVersion) < 0) {
    return { status: INSTALLATION.INCOMPATIBLE, version, binary, compatibility: 'incompatible', minVersion, testedVersions };
  }
  return { status: INSTALLATION.INSTALLED, version, binary, compatibility: testedVersions.includes(version) ? 'tested' : 'untested', minVersion, testedVersions };
}

/** Runs a short status command; maps a launch failure or timeout to an `error` result instead of throwing. */
async function statusCommand(ctx, command, args, { env, cwd, timeoutMs = 20000 } = {}) {
  const r = await (ctx.run || runToEnd)({ command, args, env: env || ctx.env, cwd, timeoutMs, signal: ctx.signal || null, purpose: 'status' });
  return r;
}

function authUnknown(detail) {
  return { status: AUTHENTICATION.UNKNOWN, detail: detail || null };
}

function onPath(names, env = process.env, platform = process.platform) {
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* next */ }
      }
    }
  }
  return null;
}

module.exports = { onPath, normalizeVersion, compareVersions, installationView, statusCommand, authUnknown };
