'use strict';

const { contractSatisfies } = require('./taxonomy');

/**
 * Deterministic capability matching. Inputs: a skill's requirements layer, the host taxonomy, the
 * tool registry and a context (user, site, granted access, time). No AI call, no network, no tool
 * execution. A selected tool is only a recommendation: running it needs the host's own
 * authorization path.
 */

const STATES = Object.freeze(['available', 'partial', 'missing', 'disconnected', 'unauthorized', 'stale', 'incompatible', 'unsupported', 'requires_review', 'disabled']);
// Lower is better. Used to pick the best candidate for a requirement.
const STATE_RANK = { available: 0, partial: 1, stale: 2, unauthorized: 3, disconnected: 4, disabled: 5, missing: 6, incompatible: 7, requires_review: 8, unsupported: 9 };
const COST_RANK = { free: 0, included: 0, unknown: 2, paid: 3 };
const IMPL_RANK = { implemented: 0, planned: 1, suggested: 2 };
const KIND_RANK = { native: 0, connector: 1, import: 2, mcp: 3, cli: 4, service: 5, manual: 6 };
const DAY = 24 * 60 * 60 * 1000;

function nowMs(now) {
  if (typeof now === 'function') return Number(now());
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'string') return Date.parse(now);
  if (Number.isFinite(now)) return now;
  return Date.now();
}

/** Static fit of one tool offer to a requirement (contract, operations, access, data mode). */
function contractFit(req, def, provide) {
  const reasons = [];
  let fit = 'full';
  if (!contractSatisfies(provide.version, req.min_version || '1.0')) return { fit: 'none', reasons: [`contract ${provide.version} does not satisfy ${req.min_version}`] };
  if (def && !contractSatisfies(provide.version, def.version.split('.')[0] + '.0')) return { fit: 'none', reasons: [`tool contract ${provide.version} is a different major version than ${def.version}`] };
  if (req.access === 'write' && !provide.access.includes('write')) return { fit: 'none', reasons: ['read-only; the requirement needs write access'] };
  if (req.data && req.data.mode && req.data.mode !== 'any' && provide.data.mode !== 'any' && provide.data.mode !== req.data.mode) {
    if (req.data.mode === 'live') return { fit: 'none', reasons: [`provides ${provide.data.mode} data; live data is required`] };
    fit = 'partial';
    reasons.push(`provides ${provide.data.mode} data, ${req.data.mode} preferred`);
  }
  const missingOps = (req.operations || []).filter((o) => provide.operations.length && !provide.operations.includes(o));
  if (missingOps.length && (req.operations || []).length && missingOps.length === req.operations.length) return { fit: 'none', reasons: [`does not support ${missingOps.join(', ')}`] };
  if (missingOps.length) { fit = 'partial'; reasons.push(`does not support ${missingOps.join(', ')}`); }
  const gran = req.data && req.data.granularity && req.data.granularity.length ? req.data.granularity : [];
  if (gran.length && provide.data.granularity.length && !gran.some((g) => provide.data.granularity.includes(g))) { fit = 'partial'; reasons.push(`granularity ${provide.data.granularity.join('/')} instead of ${gran.join('/')}`); }
  if (provide.quality === 'partial') { fit = 'partial'; reasons.push('declared as a partial implementation'); }
  return { fit, reasons };
}

/** Runtime state of a tool for a requirement in a context. */
function runtimeState(tool, provide, req, def, state, ctx) {
  const limitations = [...provide.limitations, ...tool.limitations];
  if (tool.implementation !== 'implemented') return { state: 'missing', reason: tool.implementation === 'planned' ? 'planned integration, not implemented yet' : 'suggested product, not integrated', remediation: 'integrate', limitations };
  if (state && state.enabled === false) return { state: 'disabled', reason: 'disabled by the host or user', remediation: 'enable', limitations };
  const connection = state ? state.connection : (tool.requires_auth ? 'not_configured' : 'unknown');
  if (connection === 'expired') return { state: 'disconnected', reason: 'connection expired', remediation: 'reconnect', limitations };
  if (connection === 'disconnected' || connection === 'not_configured' || connection === 'error') return { state: 'disconnected', reason: connection === 'not_configured' ? 'not configured' : connection === 'error' ? `connection error${state && state.message ? `: ${state.message}` : ''}` : 'not connected', remediation: 'connect', limitations };
  if (connection === 'unknown' && tool.requires_auth) return { state: 'disconnected', reason: 'connection not verified', remediation: 'test_connection', limitations };
  if (state && state.expires_at && Date.parse(state.expires_at) <= ctx.now) return { state: 'disconnected', reason: 'connection expired', remediation: 'reconnect', limitations };
  if (state && state.authorized === false) return { state: 'unauthorized', reason: 'account is not authorized for this tool', remediation: 'grant_access', limitations };
  const needed = req.access === 'write' ? 'write' : 'read';
  const granted = state ? state.granted_access : ['read'];
  if (!granted.includes(needed)) return { state: 'unauthorized', reason: `${needed} access not granted`, remediation: 'grant_access', limitations };
  if (ctx.permissions && !ctx.permissions.includes(needed)) return { state: 'unauthorized', reason: `${needed} access is not allowed for the current user`, remediation: 'request_permission', limitations };
  for (const p of tool.permissions) if (ctx.permissions && !ctx.permissions.includes(p)) return { state: 'unauthorized', reason: `needs permission ${p}`, remediation: 'request_permission', limitations };
  const data = state && state.data ? state.data[provide.capability] : null;
  if (data && data.available === false) return { state: 'missing', reason: data.reason ? `no data: ${data.reason}` : 'no data available', remediation: 'provide_data', limitations, data_missing: true };
  const maxAge = req.data && req.data.max_age_days != null ? req.data.max_age_days : (def && def.data.max_age_days != null ? def.data.max_age_days : null);
  if (data && data.as_of && maxAge != null && ctx.now - Date.parse(data.as_of) > maxAge * DAY) {
    return { state: 'stale', reason: `data from ${data.as_of.slice(0, 10)} is older than ${maxAge} days`, remediation: 'refresh_data', limitations };
  }
  return { state: 'available', reason: 'connected', remediation: null, limitations };
}

function preferenceRank(prefs, capability, toolId) {
  const p = prefs || {};
  const lists = [p.byCapability && p.byCapability[capability], p.order].filter(Array.isArray);
  for (const l of lists) {
    const i = l.indexOf(toolId);
    if (i >= 0) return i;
  }
  return 1000;
}

function compareCandidates(prefs, capability) {
  return (a, b) => STATE_RANK[a.state] - STATE_RANK[b.state]
    || (a.fit === b.fit ? 0 : a.fit === 'full' ? -1 : 1)
    || preferenceRank(prefs, capability, a.tool_id) - preferenceRank(prefs, capability, b.tool_id)
    || COST_RANK[a.cost] - COST_RANK[b.cost]
    || IMPL_RANK[a.implementation] - IMPL_RANK[b.implementation]
    || (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9)
    || (a.tool_id < b.tool_id ? -1 : a.tool_id > b.tool_id ? 1 : 0);
}

const REMEDIATION_TEXT = {
  integrate: 'Integrate or register a tool that provides this capability.',
  enable: 'Enable the tool.',
  reconnect: 'Reconnect the tool.',
  connect: 'Configure and connect the tool.',
  test_connection: 'Test the tool connection.',
  grant_access: 'Grant the required access to the connected account.',
  request_permission: 'Ask an administrator for the required permission.',
  provide_data: 'Make the required data available (sync or import it).',
  refresh_data: 'Refresh the data.',
  review_tag: 'Review the proposed capability tag before it can be matched.',
  define_capability: 'Map this need to a host capability.',
};

/** Resolve one requirement against the tools. */
function resolveRequirement(req, { taxonomy, tools, ctx, preferences }) {
  const base = {
    requirement_id: req.id,
    capability: req.capability,
    proposed_capability: req.proposed_capability || null,
    level: req.level,
    condition: req.condition || null,
    access: req.access,
    state: 'unsupported',
    matching_tools: [],
    selected_tool: null,
    alternative_tools: [],
    suggested_tools: [],
    missing: [],
    reason: '',
    limitations: [],
    required_permissions: [req.access],
    remediation: null,
    remediation_text: null,
    deprecated_from: [],
    ...(req.mechanism ? { mechanism: true } : {}),
  };
  if (ctx.disabledRequirements && ctx.disabledRequirements.includes(req.id)) {
    return { ...base, state: 'disabled', reason: 'requirement disabled by the host', missing: [req.capability || req.proposed_capability || req.id] };
  }
  if (!req.capability) {
    if (req.proposed_capability) return { ...base, state: 'requires_review', reason: `proposed tag ${req.proposed_capability} is unverified`, missing: [req.proposed_capability], remediation: 'review_tag', remediation_text: REMEDIATION_TEXT.review_tag };
    const names = req.original.map((o) => o.name).join(', ');
    return { ...base, state: 'unsupported', reason: `no host capability for ${names || req.id}`, missing: [req.id], remediation: 'define_capability', remediation_text: REMEDIATION_TEXT.define_capability };
  }
  const resolved = taxonomy ? taxonomy.resolve(req.capability) : { id: req.capability, definition: null, known: false, deprecated_from: [] };
  if (taxonomy && !resolved.known) {
    return { ...base, state: 'requires_review', reason: `capability ${req.capability} is not in the host taxonomy`, missing: [req.capability], remediation: 'review_tag', remediation_text: REMEDIATION_TEXT.review_tag };
  }
  const capability = resolved.id;
  const def = resolved.definition;
  base.capability = capability;
  base.deprecated_from = resolved.deprecated_from;
  if (req.access === 'write' && def && !def.access.includes('write')) {
    return { ...base, state: 'incompatible', reason: `${capability} is a read-only capability; the requirement needs write access`, missing: [capability] };
  }
  const candidates = [];
  for (const tool of tools ? tools.providersOf(capability) : []) {
    for (const provide of tool.provides.filter((p) => p.capability === capability)) {
      const fit = contractFit(req, def, provide);
      const entry = {
        tool_id: tool.id,
        name: tool.name,
        kind: tool.kind,
        implementation: tool.implementation,
        cost: tool.cost,
        fit: fit.fit,
        fit_reasons: fit.reasons,
        state: 'incompatible',
        reason: fit.reasons.join('; '),
        remediation: null,
        limitations: [...provide.limitations, ...tool.limitations],
        data_mode: provide.data.mode,
      };
      if (fit.fit !== 'none') {
        const rt = runtimeState(tool, provide, req, def, tools.getState(tool.id, ctx), ctx);
        entry.state = rt.state === 'available' && fit.fit === 'partial' ? 'partial' : rt.state;
        entry.reason = [rt.reason, ...fit.reasons].filter(Boolean).join('; ');
        entry.remediation = rt.remediation;
        entry.limitations = rt.limitations;
        entry.data_missing = !!rt.data_missing;
      }
      candidates.push(entry);
    }
  }
  if (!candidates.length) {
    return { ...base, state: 'missing', reason: `no tool provides ${capability}`, missing: [capability], remediation: 'integrate', remediation_text: REMEDIATION_TEXT.integrate };
  }
  candidates.sort(compareCandidates(preferences, capability));
  const best = candidates[0];
  const usable = candidates.filter((c) => c.state === 'available' || c.state === 'partial');
  const out = {
    ...base,
    state: best.state,
    matching_tools: candidates.map((c) => ({ tool_id: c.tool_id, name: c.name, state: c.state, fit: c.fit, implementation: c.implementation, cost: c.cost, reason: c.reason })),
    selected_tool: usable.length ? usable[0].tool_id : null,
    alternative_tools: usable.slice(1).map((c) => c.tool_id),
    suggested_tools: candidates.filter((c) => c.implementation !== 'implemented' && c.fit !== 'none').map((c) => c.tool_id),
    reason: best.reason,
    limitations: [...new Set(best.limitations)].slice(0, 10),
    remediation: best.state === 'available' ? null : best.remediation,
    data_missing: best.data_missing || false,
  };
  out.remediation_text = out.remediation ? REMEDIATION_TEXT[out.remediation] || null : null;
  if (best.state !== 'available') out.missing = [capability];
  return out;
}

/**
 * Resolve every requirement of a skill. `ctx`: { userId, siteId, permissions, now, disabledRequirements }.
 * `preferences`: { order: [toolId], byCapability: { tag: [toolId] } } (host-defined).
 * Groups: an anyOf group is satisfied by its best member; allOf by its worst member.
 */
function resolveSkillRequirements(requirements, { taxonomy = null, tools = null, context = {}, preferences = null } = {}) {
  const ctx = { ...context, now: nowMs(context.now) };
  const items = (requirements && requirements.items) || [];
  const results = items.map((r) => resolveRequirement(r, { taxonomy, tools, ctx, preferences }));
  const byId = new Map(results.map((r) => [r.requirement_id, r]));
  const groups = ((requirements && requirements.groups) || []).map((g) => {
    const members = g.members.map((m) => byId.get(m)).filter(Boolean);
    const ranked = [...members].sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state]);
    const pick = g.mode === 'anyOf' ? ranked[0] : ranked[ranked.length - 1];
    const state = pick ? pick.state : 'unsupported';
    for (const m of members) m.group = { id: g.id, mode: g.mode };
    return { id: g.id, mode: g.mode, level: g.level, members: g.members, state, satisfied_by: g.mode === 'anyOf' && pick && (state === 'available' || state === 'partial') ? pick.requirement_id : null, purpose: g.purpose };
  });
  return { requirements: results, groups, context: { userId: context.userId || null, siteId: context.siteId || null, at: new Date(ctx.now).toISOString() } };
}

module.exports = {
  resolveSkillRequirements,
  resolveRequirement,
  REQUIREMENT_STATES: STATES,
  REQUIREMENT_STATE_RANK: STATE_RANK,
};
