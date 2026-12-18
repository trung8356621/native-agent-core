'use strict';

/**
 * Independent readiness dimensions. A skill can be a useful knowledge source while execution is
 * blocked, valid for analysis while unable to write, or approved with no tools at all. Counts
 * always carry their denominator; the engine never produces percentages.
 */

const READINESS_SCHEMA = 'native-agent-core/skill-readiness@1';
const SATISFIED = new Set(['available']);
const LIMITED = new Set(['partial', 'stale']);
const LABELS = Object.freeze(['knowledge_available', 'ready_for_analysis', 'ready_with_limitations', 'missing_required_data', 'missing_required_tools', 'requires_permission', 'advisory_only', 'blocked', 'awaiting_review', 'disabled']);

function emptyCount() { return { total: 0, available: 0, limited: 0, missing: 0 }; }

/** Effective state of a requirement, taking satisfied anyOf groups into account. */
function effectiveStates(resolution) {
  const groups = new Map((resolution.groups || []).map((g) => [g.id, g]));
  return resolution.requirements.map((r) => {
    const g = r.group ? groups.get(r.group.id) : null;
    if (g && g.mode === 'anyOf' && g.satisfied_by && g.satisfied_by !== r.requirement_id) {
      return { ...r, effective: 'alternative', effective_state: g.state };
    }
    return { ...r, effective: r.state, effective_state: r.state };
  });
}

function bucket(state) {
  if (SATISFIED.has(state)) return 'available';
  if (LIMITED.has(state)) return 'limited';
  return 'missing';
}

/**
 * Security dimension from the skill's lifecycle state.
 * status: approved (an activated, validated version) | awaiting_review (candidate) | rejected | blocked (validation or security violations).
 */
function securityDimension({ lifecycle = 'awaiting_review', validation = null, violations = [] } = {}) {
  const errs = validation && Array.isArray(validation.errors) ? validation.errors : [];
  if (validation && validation.valid === false) return { status: 'blocked', reason: 'validation failed', errors: errs.slice(0, 10).map((e) => e.code), violations: violations.length };
  if (lifecycle === 'rejected') return { status: 'rejected', reason: 'rejected by a reviewer', violations: violations.length };
  if (lifecycle === 'approved' || lifecycle === 'active') return { status: 'approved', reason: 'activated after review', violations: violations.length };
  if (lifecycle === 'inactive' || lifecycle === 'disabled') return { status: 'inactive', reason: 'reviewed earlier, currently deactivated', violations: violations.length };
  return { status: 'awaiting_review', reason: 'not activated yet', violations: violations.length };
}

/**
 * Compute readiness for one skill.
 * Inputs: `knowledge` (knowledge layer), `requirements` (requirements layer), `resolution` (matcher output),
 * `security` (securityDimension output).
 */
function computeReadiness({ skillId = null, version = null, knowledge, requirements, resolution, security }) {
  const eff = effectiveStates(resolution);
  const counts = { required: emptyCount(), recommended: emptyCount(), optional: emptyCount(), conditional: emptyCount() };
  let unresolved = 0;
  const missingRequired = [];
  const enhancements = [];
  const dataMissing = [];
  const stale = [];
  let unauthorized = 0;
  let missingTools = 0;
  let mechanisms = 0;
  for (const r of eff) {
    if (r.mechanism) { mechanisms += 1; continue; }
    if (r.effective === 'alternative') { counts[r.level].total += 1; counts[r.level].available += 1; continue; }
    const b = bucket(r.state);
    counts[r.level].total += 1;
    counts[r.level][b] += 1;
    if (r.state === 'requires_review' || r.state === 'unsupported') unresolved += 1;
    const entry = { requirement_id: r.requirement_id, capability: r.capability || r.proposed_capability, level: r.level, access: r.access, state: r.state, reason: r.reason, suggested_tools: r.suggested_tools, matching_tools: r.matching_tools.map((m) => m.tool_id), remediation: r.remediation };
    if (r.level === 'required' && b !== 'available') {
      missingRequired.push(entry);
      if (r.state === 'unauthorized') unauthorized += 1;
      else if (r.data_missing) dataMissing.push(entry);
      else if (r.state === 'stale') stale.push(entry);
      else if (b === 'missing') missingTools += 1;
    } else if (r.level !== 'required' && b !== 'available') {
      enhancements.push(entry);
      if (r.state === 'stale') stale.push(entry);
    }
  }
  const counted = eff.filter((r) => !r.mechanism);
  const read = counted.filter((r) => r.access === 'read');
  const write = counted.filter((r) => r.access === 'write');
  const reqRead = read.filter((r) => r.level === 'required');
  const okState = (r) => r.effective === 'alternative' || SATISFIED.has(r.state);
  const usable = (r) => okState(r) || LIMITED.has(r.state);
  const k = knowledge.summary;
  const knowledgeStatus = k.content_sections === 0 ? 'empty' : (k.gaps > 0 ? 'partial' : 'available');

  let analysis;
  if (security.status === 'blocked' || security.status === 'rejected' || security.status === 'inactive') analysis = 'blocked';
  else if (!reqRead.length) analysis = read.some((r) => !okState(r)) ? 'limited' : 'ready';
  else if (reqRead.every(okState)) analysis = read.some((r) => !okState(r)) ? 'limited' : 'ready';
  else if (reqRead.some(usable) || read.some(usable)) analysis = 'limited';
  else analysis = 'advisory_only';
  let writeState = 'not_applicable';
  if (write.length) writeState = security.status === 'blocked' || security.status === 'rejected' || security.status === 'inactive' ? 'blocked' : write.every(okState) ? 'ready' : write.some(usable) ? 'limited' : 'unavailable';

  const dataStatus = (() => {
    if (!counted.length) return 'not_applicable';
    if (dataMissing.length) return 'missing';
    if (stale.length) return 'stale';
    if (counted.some((r) => okState(r))) return 'ready';
    return 'unknown';
  })();

  const labels = [];
  if (knowledgeStatus !== 'empty') labels.push('knowledge_available');
  if (security.status === 'awaiting_review') labels.push('awaiting_review');
  if (security.status === 'inactive') labels.push('disabled');
  if (security.status === 'blocked' || security.status === 'rejected') labels.push('blocked');
  if (analysis === 'ready') labels.push('ready_for_analysis');
  if (analysis === 'limited') labels.push('ready_with_limitations');
  if (analysis === 'advisory_only') labels.push('advisory_only');
  if (dataMissing.length || (stale.length && missingRequired.some((m) => m.state === 'stale'))) labels.push('missing_required_data');
  if (missingTools) labels.push('missing_required_tools');
  if (unauthorized) labels.push('requires_permission');
  const primary = labels.includes('blocked') ? 'blocked'
    : labels.includes('disabled') ? 'disabled'
    : labels.includes('awaiting_review') ? 'awaiting_review'
      : analysis === 'ready' ? 'ready_for_analysis'
        : analysis === 'limited' ? 'ready_with_limitations'
          : knowledgeStatus === 'empty' ? 'blocked' : 'advisory_only';

  const reqTotal = counts.required.total;
  return {
    schema: READINESS_SCHEMA,
    skill_id: skillId,
    version,
    dimensions: {
      knowledge: { status: knowledgeStatus, sections: k.content_sections, references: k.references, by_origin: k.by_origin, by_type: k.by_type, gaps: k.gaps, gap_kinds: k.gap_kinds },
      capabilities: {
        ...counts,
        unresolved,
        upstream_mechanisms: mechanisms,
        coverage: { satisfied: counts.required.available, total: reqTotal, basis: 'required requirements available now (a satisfied anyOf alternative counts as available); partial or stale ones are not counted' },
      },
      execution: { analysis, write: writeState },
      security,
      data: { status: dataStatus, missing: dataMissing.map((d) => d.requirement_id), stale: stale.map((d) => d.requirement_id) },
    },
    labels,
    primary_label: primary,
    missing_required: missingRequired,
    optional_enhancements: enhancements,
    selected_tools: [...new Set(eff.filter((r) => r.selected_tool).map((r) => r.selected_tool))].sort(),
    requirements: eff.map((r) => ({ ...r })),
    groups: resolution.groups,
    context: resolution.context,
    taxonomy_fingerprint: requirements.taxonomy_fingerprint || null,
  };
}

module.exports = { computeReadiness, securityDimension, effectiveStates, READINESS_SCHEMA, READINESS_LABELS: LABELS };
