'use strict';

const path = require('node:path');
const { fileCategory, inScope } = require('./sources');

/**
 * Impact of a changed upstream file on a ported skill:
 *   content — instructions, references or docs the port was built from
 *   runtime — scripts the original skill ran (the port never runs them, but behavior may differ)
 *   license — license or notice files that govern the skill
 *   none    — README, images and other files the port does not use
 */
function impactOf(filePath, tracking) {
  const base = path.posix.basename(filePath);
  if (/^(license|licence|copying|notice)(\.[a-z]+)?$/i.test(base)) return 'license';
  const tracked = new Set(tracking.trackedPaths || []);
  const category = fileCategory(filePath);
  if (tracked.has(filePath)) return category === 'script' ? 'runtime' : 'content';
  const inSkill = tracking.skillPath === '' || filePath.startsWith(`${tracking.skillPath}/`);
  if (!inSkill) return (tracking.scriptPaths || []).includes(filePath) ? 'runtime' : 'none';
  if (category === 'script') return 'runtime';
  if (category === 'binary') return 'none';
  if (/(^|\/)readme(\.[a-z]+)?$/i.test(filePath) || /(^|\/)changelog/i.test(filePath)) return 'none';
  return /\.(md|markdown|mdx|txt|ya?ml|json)$/i.test(filePath) ? 'content' : 'none';
}

/** Compare two file manifests ({path, blobSha, sha256}) limited to the paths that matter to one skill. */
function diffManifests(oldFiles, newFiles, tracking) {
  const relevant = (p) => inScope(p, [tracking.skillPath]) || (tracking.trackedPaths || []).includes(p) || (tracking.scriptPaths || []).includes(p) || (tracking.licensePaths || []).includes(p);
  const before = new Map(oldFiles.filter((f) => relevant(f.path)).map((f) => [f.path, f]));
  const after = new Map(newFiles.filter((f) => relevant(f.path)).map((f) => [f.path, f]));
  const changes = [];
  const same = (a, b) => (a.blobSha && b.blobSha ? a.blobSha === b.blobSha : a.sha256 && b.sha256 ? a.sha256 === b.sha256 : false);
  for (const [p, f] of after) {
    const old = before.get(p);
    if (!old) changes.push({ path: p, change: 'added', impact: impactOf(p, tracking) });
    else if (!same(old, f)) changes.push({ path: p, change: 'modified', impact: impactOf(p, tracking) });
  }
  for (const p of before.keys()) if (!after.has(p)) changes.push({ path: p, change: 'removed', impact: impactOf(p, tracking) });
  changes.sort((a, b) => (a.path < b.path ? -1 : 1));
  return {
    changes,
    affectsContent: changes.some((c) => c.impact === 'content'),
    affectsRuntime: changes.some((c) => c.impact === 'runtime'),
    licenseChanged: changes.some((c) => c.impact === 'license'),
  };
}

/** Line diff for prompts and previews. LCS with a size cap; falls back to a full replace. */
function textDiff(a, b, { maxChars = 12000 } = {}) {
  const x = String(a || '').split(/\r?\n/);
  const y = String(b || '').split(/\r?\n/);
  const lines = [];
  if (x.length * y.length > 4000000) {
    lines.push(...x.map((l) => `- ${l}`), ...y.map((l) => `+ ${l}`));
  } else {
    const n = x.length;
    const m = y.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (x[i] === y[j]) { i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) lines.push(`- ${x[i++]}`); else lines.push(`+ ${y[j++]}`);
    }
    while (i < n) lines.push(`- ${x[i++]}`);
    while (j < m) lines.push(`+ ${y[j++]}`);
  }
  let out = lines.join('\n');
  if (out.length > maxChars) out = `${out.slice(0, maxChars)}\n[... diff truncated ...]`;
  return out;
}

/** Structural diff between two Native Skill versions, for previews. */
function diffNativeSkills(before, after) {
  const section = (key, fields) => {
    const a = new Map((before && before[key] || []).map((x) => [x.id, x]));
    const b = new Map((after && after[key] || []).map((x) => [x.id, x]));
    const added = [...b.keys()].filter((k) => !a.has(k));
    const removed = [...a.keys()].filter((k) => !b.has(k));
    const modified = [...b.keys()].filter((k) => a.has(k) && fields.some((f) => JSON.stringify(a.get(k)[f]) !== JSON.stringify(b.get(k)[f])));
    return { added, removed, modified };
  };
  const capsBefore = new Set([...(before && before.required_capabilities || []), ...(before && before.optional_capabilities || [])]);
  const capsAfter = new Set([...(after && after.required_capabilities || []), ...(after && after.optional_capabilities || [])]);
  return {
    from: before ? before.native_version : null,
    to: after ? after.native_version : null,
    knowledge: section('knowledge', ['title', 'content', 'mandatory']),
    instructions: section('instructions', ['text', 'capability_ids', 'mandatory', 'order']),
    decision_rules: section('decision_rules', ['condition', 'action', 'mandatory']),
    references: section('references', ['content_hash']),
    capabilities: {
      added: [...capsAfter].filter((c) => !capsBefore.has(c)).sort(),
      removed: [...capsBefore].filter((c) => !capsAfter.has(c)).sort(),
    },
    compatibility: { from: before ? before.compatibility.status : null, to: after ? after.compatibility.status : null },
  };
}

/** Customization entries that refer to items the candidate removed or changed. */
function customizationConflicts(customizations, before, after) {
  if (!customizations) return [];
  const conflicts = [];
  const diff = diffNativeSkills(before, after);
  const removed = new Set([...diff.knowledge.removed, ...diff.instructions.removed, ...diff.decision_rules.removed]);
  const modified = new Set([...diff.knowledge.modified, ...diff.instructions.modified, ...diff.decision_rules.modified]);
  for (const id of customizations.disabled_items || []) {
    if (removed.has(id)) conflicts.push({ type: 'disabled_item_removed', item_id: id, message: `Disabled item ${id} no longer exists in the candidate.` });
    else if (modified.has(id)) conflicts.push({ type: 'disabled_item_changed', item_id: id, message: `Disabled item ${id} changed upstream; review whether it should stay disabled.` });
  }
  for (const [id] of Object.entries(customizations.overrides || {})) {
    if (removed.has(id)) conflicts.push({ type: 'override_target_removed', item_id: id, message: `Override for ${id} targets an item the candidate removed.` });
    else if (modified.has(id)) conflicts.push({ type: 'override_target_changed', item_id: id, message: `Override for ${id} targets an item that changed upstream.` });
  }
  return conflicts;
}

module.exports = { impactOf, diffManifests, textDiff, diffNativeSkills, customizationConflicts };
