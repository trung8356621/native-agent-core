'use strict';

/**
 * Layer-aware comparison of two skill versions: knowledge changes, added or removed tool
 * requirements, permission changes and readiness changes. Used to review an update before it
 * is activated.
 */

function byId(list, key = 'id') { return new Map((list || []).map((x) => [x[key], x])); }

function diffKnowledgeLayers(before, after) {
  const a = byId(before && before.sections);
  const b = byId(after && after.sections);
  const added = [];
  const removed = [];
  const changed = [];
  // Match by content hash first so renamed sections are not reported as removed + added.
  const hashA = new Map([...a.values()].map((s) => [s.content_hash, s.id]));
  const hashB = new Map([...b.values()].map((s) => [s.content_hash, s.id]));
  for (const [id, s] of b) {
    if (a.has(id)) {
      const old = a.get(id);
      if (old.content_hash !== s.content_hash || old.type !== s.type || old.origin !== s.origin) changed.push({ id, title: s.title, type: s.type, before_hash: old.content_hash, after_hash: s.content_hash, type_changed: old.type !== s.type, origin_changed: old.origin !== s.origin });
    } else if (!hashA.has(s.content_hash)) added.push({ id, title: s.title, type: s.type, origin: s.origin });
  }
  for (const [id, s] of a) if (!b.has(id) && !hashB.has(s.content_hash)) removed.push({ id, title: s.title, type: s.type, origin: s.origin });
  const gapsBefore = new Set(((before && before.gaps) || []).map((g) => `${g.kind}|${g.item}`));
  const gapsAfter = new Set(((after && after.gaps) || []).map((g) => `${g.kind}|${g.item}`));
  return {
    added, removed, changed,
    gaps_added: [...gapsAfter].filter((g) => !gapsBefore.has(g)),
    gaps_resolved: [...gapsBefore].filter((g) => !gapsAfter.has(g)),
    unchanged: added.length + removed.length + changed.length === 0,
  };
}

function reqKey(r) { return `${r.capability || r.proposed_capability || r.id}|${r.access}`; }

function diffRequirementLayers(before, after) {
  const a = new Map(((before && before.items) || []).map((r) => [reqKey(r), r]));
  const b = new Map(((after && after.items) || []).map((r) => [reqKey(r), r]));
  const added = [];
  const removed = [];
  const level_changed = [];
  for (const [k, r] of b) {
    if (!a.has(k)) added.push({ capability: r.capability || r.proposed_capability, access: r.access, level: r.level, status: r.status, original: r.original.map((o) => o.name) });
    else if (a.get(k).level !== r.level) level_changed.push({ capability: r.capability || r.proposed_capability, access: r.access, from: a.get(k).level, to: r.level });
  }
  for (const [k, r] of a) if (!b.has(k)) removed.push({ capability: r.capability || r.proposed_capability, access: r.access, level: r.level });
  const writesBefore = [...a.values()].filter((r) => r.access === 'write').map(reqKey);
  const writesAfter = [...b.values()].filter((r) => r.access === 'write').map(reqKey);
  return {
    added, removed, level_changed,
    permission_changes: {
      write_added: writesAfter.filter((k) => !writesBefore.includes(k)).map((k) => k.split('|')[0]),
      write_removed: writesBefore.filter((k) => !writesAfter.includes(k)).map((k) => k.split('|')[0]),
    },
    unverified_added: added.filter((r) => r.status !== 'mapped').map((r) => r.capability),
  };
}

function diffReadiness(before, after) {
  if (!before || !after) return null;
  const pick = (r) => ({ primary: r.primary_label, analysis: r.dimensions.execution.analysis, write: r.dimensions.execution.write, knowledge: r.dimensions.knowledge.status, coverage: `${r.dimensions.capabilities.coverage.satisfied}/${r.dimensions.capabilities.coverage.total}` });
  const a = pick(before);
  const b = pick(after);
  return { before: a, after: b, changed: JSON.stringify(a) !== JSON.stringify(b) };
}

function diffSkillLayers(before, after) {
  return {
    knowledge: diffKnowledgeLayers(before.knowledge, after.knowledge),
    requirements: diffRequirementLayers(before.requirements, after.requirements),
    readiness: diffReadiness(before.readiness, after.readiness),
  };
}

module.exports = { diffSkillLayers, diffKnowledgeLayers, diffRequirementLayers, diffReadiness };
