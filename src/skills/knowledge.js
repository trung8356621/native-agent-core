'use strict';

const { sha256, redactSecrets, estimateTokens, slugify } = require('./util');
const { scanInjection } = require('./validator');

/**
 * Knowledge layer. Professional knowledge is kept independently from what the host can execute:
 * a section survives even when no tool can produce the evidence it talks about. Each section says
 * where it came from (origin) and what happened to it (status).
 */

const KNOWLEDGE_SCHEMA = 'native-agent-core/skill-knowledge@1';
const SECTION_TYPES = Object.freeze([
  'principle', 'methodology', 'decision_tree', 'diagnostic', 'criteria', 'threshold', 'formula', 'workflow',
  'best_practice', 'data_requirement', 'interpretation', 'alternative', 'limitation', 'example', 'reference', 'other',
]);
/** source: preserved upstream knowledge; adaptation: rewritten by the porting model; host_interpretation: says how this host applies it. */
const ORIGINS = Object.freeze(['source', 'adaptation', 'host_interpretation']);
/** What happened to a piece of upstream material. */
const STATUSES = Object.freeze(['preserved', 'adapted', 'unsupported_execution', 'missing_source', 'truncated', 'rejected']);
const GAP_KINDS = Object.freeze(['missing_source', 'truncated', 'dropped', 'rejected', 'unsupported_execution']);
const ID = /^[a-z0-9][a-z0-9._-]{0,79}$/;

const TYPE_HINTS = [
  ['formula', /\b(formula|calculat(e|ed|ion)|=\s*\(|ratio of|score\s*=|weighted)\b/i],
  ['threshold', /(\b(threshold|at least|at most|no more than|less than|greater than|under|over|above|below|exceed\w*|maximum|minimum)\b[^.\n]{0,40}\d)|(\d+(\.\d+)?\s?(ms|s|kb|mb|%|px|chars?|characters|words|days|months)\b)/i],
  ['diagnostic', /\b(diagnos\w*|troubleshoot\w*|root cause|symptom\w*|check whether|detect\w*|audit\w*|inspect\w*)\b/i],
  ['criteria', /\b(criteria|criterion|checklist|evaluat\w*|scor(e|ing)|rubric|pass(es)?\b|fail(s|ed)?\b|grade)\b/i],
  ['decision_tree', /^\s*(if|when|unless)\b/i],
  ['workflow', /\b(workflow|phase \d|step \d|first,|then\b|finally\b|pipeline|process)\b/i],
  ['data_requirement', /\b(requires?|needs?)\b[^.\n]{0,40}\b(data|evidence|access|export|report)\b/i],
  ['interpretation', /\b(interpret\w*|means that|indicates?|signal\w*|suggests?)\b/i],
  ['best_practice', /\b(best practice|recommend\w*|should|avoid|prefer)\b/i],
  ['alternative', /\b(alternative\w*|instead|fallback|otherwise)\b/i],
  ['example', /\b(example|e\.g\.|for instance|sample)\b/i],
  ['principle', /\b(principle|guideline|philosophy|always|never)\b/i],
  ['methodology', /\b(method\w*|approach|framework|analysis|analy[sz]e)\b/i],
];

function classifySection(title, content) {
  const head = `${title || ''}`;
  const body = `${content || ''}`.slice(0, 3000);
  for (const [type, re] of TYPE_HINTS) if (re.test(head)) return type;
  for (const [type, re] of TYPE_HINTS) if (re.test(body)) return type;
  return 'other';
}

function str(v, max) { return typeof v === 'string' ? v.slice(0, max) : ''; }

function normalizeRefs(refs) {
  const out = [];
  for (const r of Array.isArray(refs) ? refs : []) {
    if (typeof r === 'string' && r.trim()) out.push({ path: r.trim().replace(/#.*$/, '').slice(0, 300), anchor: r.includes('#') ? r.split('#').slice(1).join('#').slice(0, 120) : null });
    else if (r && typeof r === 'object' && typeof r.path === 'string') out.push({ path: r.path.slice(0, 300), anchor: typeof r.anchor === 'string' ? r.anchor.slice(0, 120) : null });
    if (out.length >= 20) break;
  }
  return out;
}

/** Normalize one knowledge section (from a porting agent, a migration or a host). Never throws. */
function normalizeSection(input, index, used, defaults = {}) {
  const s = input && typeof input === 'object' ? input : {};
  let id = typeof s.id === 'string' && ID.test(s.id) ? s.id : `${defaults.prefix || 'ks'}-${slugify(s.title || '', 'section').slice(0, 50)}`;
  if (!ID.test(id)) id = `${defaults.prefix || 'ks'}-${index + 1}`;
  let unique = id;
  for (let n = 2; used.has(unique); n++) unique = `${id}-${n}`.slice(0, 80);
  used.add(unique);
  const title = str(s.title, 300) || defaults.title || unique;
  const content = str(s.content, 20000);
  const type = SECTION_TYPES.includes(s.type) ? s.type : classifySection(title, content);
  const origin = ORIGINS.includes(s.origin) ? s.origin : (defaults.origin || 'adaptation');
  const status = STATUSES.includes(s.status) ? s.status : (defaults.status || (origin === 'source' ? 'preserved' : 'adapted'));
  return {
    id: unique,
    type,
    title,
    content,
    origin,
    status,
    source_refs: normalizeRefs(s.source_refs),
    depends_on: (Array.isArray(s.depends_on) ? s.depends_on : []).filter((d) => typeof d === 'string' && ID.test(d)).slice(0, 20),
    topics: (Array.isArray(s.topics) ? s.topics : []).filter((t) => typeof t === 'string').map((t) => t.toLowerCase().slice(0, 60)).slice(0, 20),
    capabilities: (Array.isArray(s.capabilities) ? s.capabilities : []).filter((c) => typeof c === 'string').map((c) => c.toLowerCase().slice(0, 80)).slice(0, 20),
    evidence_required: (Array.isArray(s.evidence_required) ? s.evidence_required : []).filter((e) => typeof e === 'string').map((e) => e.slice(0, 500)).slice(0, 20),
    stage: typeof s.stage === 'string' ? s.stage.toLowerCase().slice(0, 40) : null,
    mandatory: s.mandatory === true,
    from: defaults.from || s.from || null,
    content_hash: sha256(`${title}\n${content}`),
    tokens: estimateTokens(`${title}\n${content}`),
  };
}

function isUpstreamPath(ref, sourceFiles) {
  if (!ref || !ref.path) return false;
  if (sourceFiles) return sourceFiles.has(ref.path);
  return /\.(md|markdown|txt|ya?ml|json)$/i.test(ref.path) || ref.path.includes('/');
}

/** Find host capability tags a text talks about, using only the host's detection terms. */
function detectCapabilities(textValue, taxonomy) {
  if (!taxonomy || !textValue) return [];
  const lower = String(textValue).toLowerCase();
  const found = [];
  for (const def of taxonomy.list({ includeDeprecated: false })) {
    for (const term of def.detect.terms) {
      const t = term.toLowerCase();
      if (!t) continue;
      const idx = lower.indexOf(t);
      if (idx < 0) continue;
      const before = idx === 0 ? ' ' : lower[idx - 1];
      const after = lower[idx + t.length] || ' ';
      if (/[a-z0-9]/.test(before) || /[a-z0-9]/.test(after)) continue;
      found.push(def.id);
      break;
    }
  }
  return found;
}

/**
 * Build the knowledge layer of a Native Skill. Schema 1.1 documents carry `knowledge_base`; for
 * schema 1.0 documents the layer is derived deterministically from knowledge, decision rules,
 * instructions, analysis, limitations and coverage. The stored version is never modified.
 *
 * Options: `taxonomy` (to tag evidence needs), `report` (porting report: omitted/truncated sources),
 * `sourceFiles` (Set of snapshot paths, to tell upstream references from host ids).
 */
function deriveKnowledgeLayer(doc, { taxonomy = null, report = null, sourceFiles = null } = {}) {
  const used = new Set();
  const sections = [];
  const gaps = [];
  const fromDoc = doc && doc.knowledge_base && Array.isArray(doc.knowledge_base.sections);
  if (fromDoc) {
    doc.knowledge_base.sections.forEach((s, i) => sections.push(normalizeSection(s, i, used, { prefix: 'ks' })));
    for (const g of Array.isArray(doc.knowledge_base.gaps) ? doc.knowledge_base.gaps : []) gaps.push(normalizeGap(g));
  } else if (doc) {
    const originOf = (refs) => (normalizeRefs(refs).some((r) => isUpstreamPath(r, sourceFiles)) ? 'source' : 'adaptation');
    (doc.knowledge || []).forEach((k, i) => {
      const origin = originOf(k.source_refs);
      sections.push(normalizeSection({ ...k, origin, status: origin === 'source' ? 'preserved' : 'adapted' }, i, used, { prefix: 'k', from: `knowledge:${k.id}` }));
    });
    (doc.decision_rules || []).forEach((r, i) => {
      const cond = /^(if|when|unless|whenever)\b/i.test(r.condition) ? r.condition : `If ${r.condition}`;
      const origin = originOf(r.source_refs);
      sections.push(normalizeSection({ id: r.id, type: 'decision_tree', title: r.condition.slice(0, 160), content: `${cond} → ${r.action}`, source_refs: r.source_refs, mandatory: r.mandatory, origin, status: origin === 'source' ? 'preserved' : 'adapted' }, i, used, { prefix: 'r', from: `decision_rule:${r.id}` }));
    });
    (doc.instructions || []).forEach((ins, i) => {
      const hostBound = Array.isArray(ins.capability_ids) && ins.capability_ids.length > 0;
      const origin = hostBound ? 'host_interpretation' : originOf(ins.source_refs);
      sections.push(normalizeSection({ id: `step-${ins.id}`, type: hostBound ? 'workflow' : classifySection('', ins.text) === 'other' ? 'methodology' : classifySection('', ins.text), title: ins.text.split(/[.:\n]/)[0].slice(0, 160), content: ins.text, source_refs: ins.source_refs, mandatory: ins.mandatory, origin, status: origin === 'source' ? 'preserved' : 'adapted' }, i, used, { prefix: 'i', from: `instruction:${ins.id}` }));
    });
    const a = doc.analysis || {};
    (a.methodology || []).forEach((m, i) => sections.push(normalizeSection({ type: 'methodology', title: `Methodology ${i + 1}`, content: m, origin: 'adaptation' }, i, used, { prefix: 'm', from: 'analysis.methodology' })));
    (a.expertise || []).forEach((m, i) => sections.push(normalizeSection({ type: 'principle', title: `Expertise ${i + 1}`, content: m, origin: 'adaptation' }, i, used, { prefix: 'e', from: 'analysis.expertise' })));
    (doc.limitations || []).forEach((l, i) => {
      const host = /\b(host|not supported by the host|unavailable|kept as guidance)\b/i.test(l);
      sections.push(normalizeSection({ type: 'limitation', title: l.split(/[.:]/)[0].slice(0, 160), content: l, origin: host ? 'host_interpretation' : 'adaptation' }, i, used, { prefix: 'l', from: 'limitations' }));
    });
    for (const c of doc.coverage || []) {
      if (c.status === 'dropped') gaps.push(normalizeGap({ kind: 'dropped', item: c.item, note: c.note }));
    }
    const violations = (doc.compatibility && doc.compatibility.violations) || [];
    for (const v of violations) gaps.push(normalizeGap({ kind: 'unsupported_execution', item: v.capability_id || v.requirement_id || v.code, note: v.message }));
  }
  if (doc && Array.isArray(doc.references)) {
    doc.references.forEach((r, i) => sections.push(normalizeSection({ id: `ref-${r.id}`, type: 'reference', title: r.title || r.path, content: '', source_refs: [r.path], origin: 'source', status: 'preserved' }, i, used, { prefix: 'ref', from: `reference:${r.id}` })));
  }
  for (const o of (report && report.omitted_sources) || []) {
    gaps.push(normalizeGap({ kind: o.reason === 'truncated' ? 'truncated' : 'missing_source', item: o.path, note: o.reason === 'truncated' ? 'Source was truncated by the porting source budget.' : 'Source was not sent to the porting model (budget).' }));
  }
  if (taxonomy) {
    for (const s of sections) {
      const tags = detectCapabilities(`${s.title}\n${s.content}`, taxonomy);
      s.capabilities = [...new Set([...s.capabilities.map((c) => taxonomy.canonicalId(c)), ...tags])].slice(0, 20);
    }
  }
  // Content safety: a section that carries a scope-changing directive is kept out and reported.
  const safe = [];
  for (const s of sections) {
    const hits = scanInjection(`${s.title}\n${s.content}`);
    if (hits.length) gaps.push(normalizeGap({ kind: 'rejected', item: s.id, note: `Rejected: scope-changing directive (${hits.join(', ')}).` }));
    else safe.push(s);
  }
  const dedupGaps = [];
  const seen = new Set();
  for (const g of gaps) { const k = `${g.kind}|${g.item}`; if (!seen.has(k)) { seen.add(k); dedupGaps.push(g); } }
  return {
    schema: KNOWLEDGE_SCHEMA,
    derived: !fromDoc,
    sections: safe,
    gaps: dedupGaps,
    summary: summarizeKnowledge(safe, dedupGaps),
  };
}

function normalizeGap(g) {
  const x = g && typeof g === 'object' ? g : {};
  return {
    kind: GAP_KINDS.includes(x.kind) ? x.kind : 'missing_source',
    item: redactSecrets(str(x.item, 300)) || 'unknown',
    note: redactSecrets(str(x.note, 1000)),
  };
}

function summarizeKnowledge(sections, gaps) {
  const byType = {};
  const byOrigin = { source: 0, adaptation: 0, host_interpretation: 0 };
  for (const s of sections) {
    byType[s.type] = (byType[s.type] || 0) + 1;
    byOrigin[s.origin] += 1;
  }
  const content = sections.filter((s) => s.type !== 'reference');
  return {
    sections: sections.length,
    content_sections: content.length,
    references: sections.length - content.length,
    by_type: byType,
    by_origin: byOrigin,
    gaps: gaps.length,
    gap_kinds: gaps.reduce((acc, g) => { acc[g.kind] = (acc[g.kind] || 0) + 1; return acc; }, {}),
    tokens: content.reduce((n, s) => n + s.tokens, 0),
  };
}

module.exports = {
  deriveKnowledgeLayer,
  normalizeSection,
  classifySection,
  detectCapabilities,
  summarizeKnowledge,
  KNOWLEDGE_SCHEMA,
  KNOWLEDGE_SECTION_TYPES: SECTION_TYPES,
  KNOWLEDGE_ORIGINS: ORIGINS,
  KNOWLEDGE_STATUSES: STATUSES,
  KNOWLEDGE_GAP_KINDS: GAP_KINDS,
};
