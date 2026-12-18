'use strict';

const { redactSecrets, slugify } = require('./util');
const { isCapabilityTag, parseContractVersion } = require('./taxonomy');
const { detectCapabilities } = require('./knowledge');

/**
 * Requirements layer: what a skill needs from its host, expressed as functional capability tags.
 * Original upstream tool names are kept as source references only. Unknown needs stay unresolved
 * (or carry an unverified proposed tag); they are never executable and never registered as tools.
 */

const REQUIREMENTS_SCHEMA = 'native-agent-core/skill-requirements@1';
const LEVELS = Object.freeze(['required', 'recommended', 'optional', 'conditional']);
const LEVEL_RANK = { required: 0, conditional: 1, recommended: 2, optional: 3 };
const ORIGINAL_KINDS = Object.freeze(['external_service', 'api', 'mcp', 'cli', 'browser', 'file', 'script', 'dataset', 'credential', 'runtime', 'product', 'host_capability', 'other']);
const ORIGINS = Object.freeze(['discovery', 'agent', 'migration', 'limitation', 'knowledge_mention', 'host']);
const EXECUTABLE_KEYS = ['adapter', 'handler', 'command', 'commands', 'endpoint', 'url', 'install', 'mcp_server', 'mcp_servers', 'script', 'run', 'exec', 'env', 'credentials', 'api_key', 'token', 'permissions', 'grant'];
/** Requirements the Skill Engine satisfies itself (bundled references are delivered as context). */
const BUILTIN = new Set(['filesystem:filesystem.read']);
/**
 * Upstream execution mechanisms (script runtimes, shells, local file output, credentials, and bundled
 * scripts whose function maps to no known capability). They say how the upstream skill ran, not what it
 * needs functionally; the functional need is carried by the capability requirements next to them (a
 * script whose function is recognised by the taxonomy is mapped to that capability instead). They stay
 * visible as unsupported execution for host review, but are not counted as missing capabilities.
 */
const MECHANISM = (id) => /^(runtime|shell|credential|script):/.test(id) || id === 'filesystem:filesystem.write';

function str(v, max) { return typeof v === 'string' ? redactSecrets(v).slice(0, max) : ''; }

function kindFromRequirementId(id) {
  const k = String(id || '').split(':')[0];
  return {
    script: 'script', runtime: 'runtime', shell: 'cli', browser: 'browser', credential: 'credential', external_api: 'api', mcp: 'mcp',
    network: 'external_service', filesystem: 'file', agent: 'other', tool: 'other',
  }[k] || 'other';
}

function strongerLevel(a, b) { return LEVEL_RANK[a] <= LEVEL_RANK[b] ? a : b; }

function matchRequirementId(pattern, id) {
  if (pattern === id) return true;
  if (pattern.endsWith('*')) return id.startsWith(pattern.slice(0, -1));
  return false;
}

/** Map an upstream requirement (discovery id + evidence) to host tags using only host detection hints. */
function tagsForUpstream(reqId, evidenceText, taxonomy) {
  if (!taxonomy) return [];
  const out = new Set();
  const base = String(reqId).split('/').pop().toLowerCase();
  for (const def of taxonomy.list({ includeDeprecated: false })) {
    if (def.detect.requirement_ids.some((p) => matchRequirementId(p, reqId))) out.add(def.id);
    else if (reqId.startsWith('script:') && def.detect.files.some((f) => f.toLowerCase() === base)) out.add(def.id);
  }
  if (!out.size && evidenceText) for (const t of detectCapabilities(evidenceText, taxonomy)) out.add(t);
  return [...out];
}

function tagsForHostCapability(capId, taxonomy) {
  if (!taxonomy) return [];
  return taxonomy.list({ includeDeprecated: false }).filter((d) => d.detect.host_capabilities.includes(capId)).map((d) => d.id);
}

function normalizeOriginal(o) {
  const x = o && typeof o === 'object' ? o : { name: String(o || '') };
  const name = str(x.name, 200);
  if (!name) return null;
  const ref = x.source_ref && typeof x.source_ref === 'object' ? x.source_ref : (typeof x.source_ref === 'string' ? { path: x.source_ref } : null);
  return {
    name,
    kind: ORIGINAL_KINDS.includes(x.kind) ? x.kind : 'other',
    source_ref: ref ? { path: str(ref.path, 300), line: Number.isInteger(ref.line) ? ref.line : null, excerpt: str(ref.excerpt, 300) } : null,
  };
}

/**
 * Normalize one requirement item. Executable fields (commands, endpoints, credentials,
 * permissions...) are dropped and reported, so imported content cannot smuggle execution scope.
 */
function normalizeRequirement(input, { taxonomy = null, used = new Set(), index = 0, origin = 'agent', rejected = [] } = {}) {
  const r = input && typeof input === 'object' ? input : {};
  for (const key of EXECUTABLE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(r, key)) rejected.push({ code: 'executable_field', requirement: str(r.id || r.capability || `#${index}`, 80), field: key });
  }
  let capability = typeof r.capability === 'string' ? r.capability.trim().toLowerCase() : null;
  let status = 'unresolved';
  let proposed = null;
  if (capability && !isCapabilityTag(capability)) { rejected.push({ code: 'invalid_capability_tag', requirement: str(r.id, 80), field: 'capability', value: capability.slice(0, 80) }); capability = null; }
  if (capability && taxonomy) {
    const resolved = taxonomy.resolve(capability);
    if (resolved.known) { capability = resolved.id; status = 'mapped'; } else { proposed = resolved.id; capability = null; status = 'unverified'; }
  } else if (capability) {
    status = 'mapped';
  }
  if (!capability && !proposed && typeof r.proposed_capability === 'string' && isCapabilityTag(r.proposed_capability.trim().toLowerCase())) {
    proposed = r.proposed_capability.trim().toLowerCase();
    status = 'unverified';
  }
  const level = LEVELS.includes(r.level) ? r.level : (r.required === false ? 'optional' : 'required');
  const access = r.access === 'write' ? 'write' : 'read';
  const minVersion = parseContractVersion(r.min_version || '1.0');
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  const originals = (Array.isArray(r.original) ? r.original : (Array.isArray(r.original_tools) ? r.original_tools : [])).map(normalizeOriginal).filter(Boolean).slice(0, 10);
  let id = typeof r.id === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(r.id) ? r.id : `req-${slugify(capability || proposed || (originals[0] && originals[0].name) || 'item', 'item').slice(0, 60)}${access === 'write' ? '-write' : ''}`;
  let unique = id;
  for (let n = 2; used.has(unique); n++) unique = `${id}-${n}`.slice(0, 80);
  used.add(unique);
  id = unique;
  return {
    id,
    capability,
    proposed_capability: proposed,
    status,
    level,
    condition: level === 'conditional' ? str(r.condition, 500) || null : null,
    access,
    operations: (Array.isArray(r.operations) ? r.operations : []).filter((o) => typeof o === 'string').map((o) => o.toLowerCase().slice(0, 60)).slice(0, 20),
    data: {
      mode: ['live', 'historical', 'snapshot', 'any'].includes(data.mode) ? data.mode : 'any',
      granularity: (Array.isArray(data.granularity) ? data.granularity : []).filter((g) => typeof g === 'string').slice(0, 5),
      max_age_days: Number.isFinite(data.max_age_days) && data.max_age_days >= 0 ? Math.floor(data.max_age_days) : null,
    },
    min_version: minVersion ? minVersion.text : '1.0',
    purpose: str(r.purpose, 500),
    enables: str(r.enables, 500),
    when_missing: str(r.when_missing, 500),
    original: originals,
    knowledge_refs: (Array.isArray(r.knowledge_refs) ? r.knowledge_refs : []).filter((k) => typeof k === 'string').slice(0, 20),
    origin: ORIGINS.includes(r.origin) ? r.origin : origin,
    ...(r.mechanism === true ? { mechanism: true } : {}),
  };
}

function normalizeGroup(g, ids, used) {
  if (!g || typeof g !== 'object') return null;
  const mode = g.mode === 'allOf' ? 'allOf' : g.mode === 'anyOf' ? 'anyOf' : null;
  if (!mode) return null;
  const members = (Array.isArray(g.members) ? g.members : []).filter((m) => ids.has(m));
  if (members.length < 2) return null;
  let id = typeof g.id === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(g.id) ? g.id : `grp-${slugify(members.join('-'), 'group').slice(0, 60)}`;
  for (let n = 2; used.has(id); n++) id = `${id}-${n}`;
  used.add(id);
  return { id, mode, members: [...new Set(members)], level: LEVELS.includes(g.level) ? g.level : 'required', purpose: str(g.purpose, 500) };
}

/** Merge requirements that ask for the same capability and access; keep every original reference. */
function mergeRequirements(items) {
  const byKey = new Map();
  const out = [];
  for (const r of items) {
    const key = r.capability ? `cap:${r.capability}|${r.access}` : r.proposed_capability ? `prop:${r.proposed_capability}|${r.access}` : null;
    if (!key) { out.push(r); continue; }
    const existing = byKey.get(key);
    if (!existing) { byKey.set(key, r); out.push(r); continue; }
    existing.level = strongerLevel(existing.level, r.level);
    if (existing.level !== 'conditional') existing.condition = null;
    for (const o of r.original) if (existing.original.length < 10 && !existing.original.some((x) => x.name === o.name)) existing.original.push(o);
    for (const op of r.operations) if (!existing.operations.includes(op)) existing.operations.push(op);
    for (const k of r.knowledge_refs) if (!existing.knowledge_refs.includes(k)) existing.knowledge_refs.push(k);
    if (!existing.purpose && r.purpose) existing.purpose = r.purpose;
    if (!existing.enables && r.enables) existing.enables = r.enables;
    if (!existing.when_missing && r.when_missing) existing.when_missing = r.when_missing;
    if (r.data.mode !== 'any' && existing.data.mode === 'any') existing.data.mode = r.data.mode;
    if (r.data.max_age_days != null) existing.data.max_age_days = existing.data.max_age_days == null ? r.data.max_age_days : Math.min(existing.data.max_age_days, r.data.max_age_days);
    r.merged_into = existing.id;
  }
  return out;
}

/**
 * Build the requirements layer of a Native Skill.
 * - Schema 1.1 documents carry `requirements` (from the porting agent); tags are re-resolved
 *   against the current taxonomy, so a later host vocabulary change does not need a new port.
 * - Schema 1.0 documents are migrated: upstream requirements from capability_mappings, host
 *   capabilities used by instructions, write capabilities that were stripped, and evidence named
 *   in limitations.
 * - `catalogSkill` (a discovery record) adds upstream requirements found by static detection.
 * Returns { schema, items, groups, unresolved, rejected }.
 */
function deriveRequirementsLayer(doc, { taxonomy = null, catalogSkill = null, knowledge = null } = {}) {
  const used = new Set();
  const rejected = [];
  const raw = [];
  const has11 = doc && doc.requirements && Array.isArray(doc.requirements.items);
  if (has11) {
    doc.requirements.items.forEach((r, i) => raw.push(normalizeRequirement(r, { taxonomy, used, index: i, origin: 'agent', rejected })));
  }
  const upstream = [];
  if (!has11 && doc) {
    for (const m of doc.capability_mappings || []) upstream.push({ id: m.requirement_id, required: !!m.required, evidence: m.reason || '', hostCapability: m.capability_id || null, status: m.status });
  }
  if (catalogSkill) {
    for (const r of catalogSkill.requirements || []) {
      if (!upstream.some((u) => u.id === r.id)) upstream.push({ id: r.id, required: !!r.required, evidence: (r.evidence || []).map((e) => e.excerpt).join('\n'), refs: r.evidence || [] });
    }
  }
  for (const u of upstream) {
    if (BUILTIN.has(u.id)) continue;
    const kind = kindFromRequirementId(u.id);
    const name = String(u.id).split(':').slice(1).join(':') || u.id;
    let tags = tagsForUpstream(u.id, `${name}\n${u.evidence || ''}`, taxonomy);
    if (!tags.length && u.hostCapability && u.status !== 'unsupported') tags = tagsForHostCapability(u.hostCapability, taxonomy);
    const ref = u.refs && u.refs[0] ? { path: u.refs[0].path, line: u.refs[0].line, excerpt: u.refs[0].excerpt } : null;
    const original = [{ name, kind, source_ref: ref }];
    const isWrite = /\b(write|edit|update|publish|create|delete)\b/i.test(name) || u.id === 'filesystem:filesystem.write';
    if (tags.length) {
      for (const t of tags) raw.push(normalizeRequirement({ capability: t, level: u.required ? 'required' : 'optional', access: isWrite && taxonomy && (taxonomy.get(t) || {}).access && taxonomy.get(t).access.includes('write') ? 'write' : 'read', original }, { taxonomy, used, origin: has11 ? 'discovery' : 'migration', rejected }));
    } else {
      const mechanism = MECHANISM(u.id);
      raw.push(normalizeRequirement({ id: `upstream-${slugify(name, 'req').slice(0, 60)}`, level: u.required ? 'required' : 'optional', original, mechanism, purpose: mechanism ? 'Upstream execution mechanism; not executable in this host.' : '' }, { taxonomy, used, origin: has11 ? 'discovery' : 'migration', rejected }));
    }
  }
  if (!has11 && doc) {
    // Host capabilities the ported instructions actually use.
    for (const ins of doc.instructions || []) {
      for (const c of ins.capability_ids || []) {
        for (const t of tagsForHostCapability(c, taxonomy)) {
          raw.push(normalizeRequirement({ capability: t, level: ins.mandatory ? 'required' : 'recommended', original: [{ name: c, kind: 'host_capability' }], knowledge_refs: [`step-${ins.id}`] }, { taxonomy, used, origin: 'migration', rejected }));
        }
      }
    }
    // Write capabilities stripped by the 1.0 assembler (unavailable / outside the porting policy).
    for (const v of (doc.compatibility && doc.compatibility.violations) || []) {
      if (!v.capability_id) continue;
      for (const t of tagsForHostCapability(v.capability_id, taxonomy)) {
        raw.push(normalizeRequirement({ capability: t, level: 'optional', access: 'write', original: [{ name: v.capability_id, kind: 'host_capability' }], purpose: str(v.message, 300) }, { taxonomy, used, origin: 'migration', rejected }));
      }
    }
    // Evidence the model said the host cannot provide.
    for (const l of doc.limitations || []) {
      for (const t of detectCapabilities(l, taxonomy)) {
        raw.push(normalizeRequirement({ capability: t, level: 'recommended', original: [{ name: str(l, 160), kind: 'other' }], when_missing: str(l, 500) }, { taxonomy, used, origin: 'limitation', rejected }));
      }
    }
  }
  // Knowledge that talks about evidence a capability produces: optional enhancement.
  if (knowledge && taxonomy) {
    for (const s of knowledge.sections) {
      for (const t of s.capabilities) {
        raw.push(normalizeRequirement({ capability: t, level: 'optional', knowledge_refs: [s.id], original: [] }, { taxonomy, used, origin: 'knowledge_mention', rejected }));
      }
    }
  }
  const items = mergeRequirements(raw);
  const ids = new Set(items.map((r) => r.id));
  const groupIds = new Set();
  const groups = has11 ? (doc.requirements.groups || []).map((g) => normalizeGroup(remapGroup(g, raw), ids, groupIds)).filter(Boolean) : [];
  return {
    schema: REQUIREMENTS_SCHEMA,
    derived: !has11,
    taxonomy_fingerprint: taxonomy ? taxonomy.fingerprint() : null,
    items: items.sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || (a.id < b.id ? -1 : 1)),
    groups,
    unresolved: items.filter((r) => r.status !== 'mapped').map((r) => r.id),
    rejected,
  };
}

function remapGroup(g, raw) {
  if (!g || !Array.isArray(g.members)) return g;
  return { ...g, members: g.members.map((m) => { const r = raw.find((x) => x.id === m); return r && r.merged_into ? r.merged_into : m; }) };
}

/**
 * Execution layer: the steps a host could run, each linked to requirement ids. Steps whose
 * requirements are not mapped are guidance only. No step ever carries a command or a tool name.
 */
function deriveExecutionLayer(doc, requirements) {
  const steps = [];
  const byHostCap = new Map();
  for (const r of requirements.items) for (const o of r.original) if (o.kind === 'host_capability') {
    if (!byHostCap.has(o.name)) byHostCap.set(o.name, []);
    byHostCap.get(o.name).push(r.id);
  }
  if (doc && doc.execution && Array.isArray(doc.execution.steps)) {
    const ids = new Set(requirements.items.map((r) => r.id));
    doc.execution.steps.slice(0, 200).forEach((s, i) => {
      if (!s || typeof s !== 'object') return;
      const reqIds = (Array.isArray(s.requirement_ids) ? s.requirement_ids : []).filter((x) => ids.has(x));
      steps.push({ id: typeof s.id === 'string' ? s.id.slice(0, 80) : `x-${i + 1}`, order: Number.isInteger(s.order) ? s.order : i + 1, text: str(s.text, 4000), requirement_ids: reqIds, access: s.access === 'write' ? 'write' : 'read', mode: reqIds.length ? 'executable' : 'guidance_only' });
    });
  } else if (doc) {
    (doc.instructions || []).forEach((ins, i) => {
      const reqIds = [...new Set((ins.capability_ids || []).flatMap((c) => byHostCap.get(c) || []))];
      steps.push({ id: ins.id, order: Number.isInteger(ins.order) ? ins.order : i + 1, text: str(ins.text, 4000), requirement_ids: reqIds, access: 'read', mode: reqIds.length ? 'executable' : 'guidance_only' });
    });
    for (const r of requirements.items.filter((x) => x.access === 'write')) {
      steps.push({ id: `write-${r.id}`.slice(0, 80), order: 1000 + steps.length, text: r.purpose || `Write step needing ${r.capability || r.proposed_capability}.`, requirement_ids: [r.id], access: 'write', mode: 'executable' });
    }
  }
  return { steps: steps.sort((a, b) => a.order - b.order) };
}

module.exports = {
  deriveRequirementsLayer,
  deriveExecutionLayer,
  normalizeRequirement,
  REQUIREMENTS_SCHEMA,
  REQUIREMENT_LEVELS: LEVELS,
  REQUIREMENT_EXECUTABLE_KEYS: EXECUTABLE_KEYS,
};
