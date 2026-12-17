'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/**
 * B-43: when the Desktop is started from a packaged (MSIX) Windows app, writes to `%APPDATA%` are silently
 * redirected to `%LOCALAPPDATA%\Packages\<package>\LocalCache\Roaming`. Child processes report the physical
 * location, so a native runtime given the `%APPDATA%` path as its workspace sees its own files as outside it.
 *
 * This finds the physical folder behind `dir` (a marker file is written through the logical path and looked up
 * under each package's LocalCache) so runtime and workspace folders are handed to native runtimes by the path
 * they will see. Nothing is moved and no permission or file policy is changed. Returns `dir` unchanged when it
 * is not redirected, not under `%APPDATA%`, or not on Windows.
 */
function resolvePhysicalDir(dir, { platform = process.platform, env = process.env, fsImpl = fs } = {}) {
  const result = { logical: dir, physical: dir, redirected: false };
  if (platform !== 'win32' || !dir || !env.APPDATA || !env.LOCALAPPDATA) return result;
  const appData = path.resolve(env.APPDATA);
  const rel = path.relative(appData.toLowerCase(), path.resolve(dir).toLowerCase());
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return result;
  const relExact = path.resolve(dir).slice(appData.length + 1);
  const marker = `.physical-path-probe-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fsImpl.mkdirSync(dir, { recursive: true });
    fsImpl.writeFileSync(path.join(dir, marker), '', 'utf8');
  } catch {
    return result;
  }
  try {
    const packagesDir = path.join(env.LOCALAPPDATA, 'Packages');
    let packages = [];
    try { packages = fsImpl.readdirSync(packagesDir); } catch { packages = []; }
    for (const pkg of packages) {
      const candidate = path.join(packagesDir, pkg, 'LocalCache', 'Roaming', relExact);
      if (fsImpl.existsSync(path.join(candidate, marker))) {
        return { logical: dir, physical: candidate, redirected: true, package: pkg };
      }
    }
    return result;
  } finally {
    try { fsImpl.unlinkSync(path.join(dir, marker)); } catch { /* best effort */ }
  }
}

module.exports = { resolvePhysicalDir };
