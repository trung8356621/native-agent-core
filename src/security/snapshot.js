'use strict';

/**
 * Cheap filesystem snapshots (path → size:mtime) used as independent evidence that a turn did not
 * change files it was not allowed to change. Bounded so a large tree cannot stall a turn.
 */

const fs = require('node:fs');
const path = require('node:path');

function snapshotTree(root, { maxEntries = 5000, ignore = [] } = {}) {
  const out = new Map();
  let truncated = false;
  const ignored = (p) => ignore.some((i) => p === i || p.startsWith(i + path.sep));
  const walk = (dir) => {
    if (truncated) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (ignored(p)) continue;
      if (out.size >= maxEntries) { truncated = true; return; }
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      out.set(path.relative(root, p), `${e.isDirectory() ? 'd' : (e.isSymbolicLink() ? 'l' : 'f')}:${st.size}:${Math.round(st.mtimeMs)}`);
      if (e.isDirectory() && !e.isSymbolicLink()) walk(p);
    }
  };
  walk(root);
  return { root, entries: out, truncated };
}

/** Changes between two snapshots: [{ change: 'created'|'modified'|'deleted', path }] */
function diffSnapshots(before, after, { allow = () => false } = {}) {
  const changes = [];
  const keys = new Set([...before.entries.keys(), ...after.entries.keys()]);
  for (const k of keys) {
    const a = before.entries.get(k);
    const b = after.entries.get(k);
    if (a === b) continue;
    // Directory mtimes change when children change; the child entry carries the evidence.
    if (a && b && a.startsWith('d:') && b.startsWith('d:')) continue;
    const change = !a ? 'created' : (!b ? 'deleted' : 'modified');
    if (allow(k, change)) continue;
    changes.push({ change, path: k });
  }
  return { changes, truncated: before.truncated || after.truncated };
}

module.exports = { snapshotTree, diffSnapshots };
