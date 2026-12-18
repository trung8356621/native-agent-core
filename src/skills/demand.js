'use strict';

/**
 * Tool demand: which missing capabilities would help the largest number of installed skills.
 * Derived from readiness results; each skill is counted at most once per capability, with its
 * strongest level (required beats recommended beats optional).
 */

const LEVEL_RANK = { required: 0, conditional: 1, recommended: 2, optional: 3 };

/**
 * `readiness`: list of computeReadiness() results. `tools`: tool registry. `taxonomy`: taxonomy.
 * Returns rows sorted by skills needing the capability as required, then by all affected skills.
 */
function computeToolDemand(readiness, { tools = null, taxonomy = null } = {}) {
  const rows = new Map();
  for (const r of readiness || []) {
    const perSkill = new Map();
    for (const req of r.requirements || []) {
      if (req.mechanism || req.effective === 'alternative' || req.state === 'available') continue;
      const cap = req.capability || req.proposed_capability;
      if (!cap) continue;
      const prev = perSkill.get(cap);
      if (!prev || LEVEL_RANK[req.level] < LEVEL_RANK[prev.level]) perSkill.set(cap, { level: req.level, state: req.state, access: req.access, unverified: !req.capability });
    }
    for (const [cap, info] of perSkill) {
      if (!rows.has(cap)) rows.set(cap, { capability: cap, skills: [], required: 0, recommended: 0, optional: 0, states: {}, unverified: info.unverified });
      const row = rows.get(cap);
      row.skills.push({ skill_id: r.skill_id, level: info.level, state: info.state, access: info.access });
      if (info.level === 'required' || info.level === 'conditional') row.required += 1;
      else if (info.level === 'recommended') row.recommended += 1;
      else row.optional += 1;
      row.states[info.state] = (row.states[info.state] || 0) + 1;
    }
  }
  const out = [];
  for (const row of rows.values()) {
    const def = taxonomy ? taxonomy.get(row.capability) : null;
    const providers = tools ? tools.providersOf(row.capability) : [];
    const implemented = providers.filter((t) => t.implementation === 'implemented');
    const suggested = providers.filter((t) => t.implementation !== 'implemented');
    const related = def ? def.related : [];
    const alternatives = tools ? related.flatMap((c) => tools.providersOf(c).filter((t) => t.implementation === 'implemented').map((t) => ({ tool_id: t.id, name: t.name, capability: c }))) : [];
    let implementation = 'none';
    if (implemented.length) implementation = 'implemented_not_ready';
    else if (providers.some((t) => t.implementation === 'planned')) implementation = 'planned';
    else if (suggested.length) implementation = 'suggested_only';
    out.push({
      capability: row.capability,
      display_name: def ? def.display_name : row.capability,
      category: def ? def.category : 'unverified',
      unverified: row.unverified || !def,
      affected_skills: row.skills.length,
      required: row.required,
      recommended: row.recommended,
      optional: row.optional,
      skills: row.skills.sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || (a.skill_id < b.skill_id ? -1 : 1)),
      states: row.states,
      implemented_tools: implemented.map((t) => ({ tool_id: t.id, name: t.name, cost: t.cost })),
      suggested_tools: suggested.map((t) => ({ tool_id: t.id, name: t.name, cost: t.cost, implementation: t.implementation })),
      alternatives,
      implementation,
    });
  }
  out.sort((a, b) => b.required - a.required || b.affected_skills - a.affected_skills || (a.capability < b.capability ? -1 : 1));
  return {
    schema: 'native-agent-core/tool-demand@1',
    skills_considered: (readiness || []).length,
    counting: 'Each skill counts once per capability, at its strongest level. "required" includes conditional requirements.',
    rows: out,
  };
}

module.exports = { computeToolDemand };
