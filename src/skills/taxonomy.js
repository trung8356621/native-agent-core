'use strict';

const { EventEmitter } = require('node:events');
const { skillError } = require('./errors');
const { hashJson, clone, redactSecrets } = require('./util');

/**
 * Generic capability taxonomy. A capability is a functional requirement ("crawl a website",
 * "read historical search performance"), never a product. The core ships no capability
 * definitions: the host application registers its own vocabulary.
 *
 * Definitions registered by the host are authoritative. Tags proposed by discovery or by a
 * porting agent are kept apart as unverified proposals until the host approves them.
 */

const CAPABILITY_TAG = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,5}$/;
const CONTRACT_VERSION = /^(\d{1,4})\.(\d{1,4})$/;
const ACCESS = Object.freeze(['read', 'write']);
const DATA_MODES = Object.freeze(['live', 'historical', 'snapshot', 'any']);
const FIELD_LIMIT = 1000;

function text(value, max = FIELD_LIMIT) {
  return typeof value === 'string' ? redactSecrets(value).slice(0, max) : '';
}

function list(value, max = 50, len = 200) {
  return Array.isArray(value) ? [...new Set(value.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim().slice(0, len)))].slice(0, max) : [];
}

function parseContractVersion(v) {
  const m = CONTRACT_VERSION.exec(String(v || '1.0'));
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), text: `${Number(m[1])}.${Number(m[2])}` };
}

/** `provided` satisfies `required` when the major versions match and the minor is not older. */
function contractSatisfies(provided, required) {
  const p = parseContractVersion(provided);
  const r = parseContractVersion(required || '1.0');
  if (!p || !r) return false;
  return p.major === r.major && p.minor >= r.minor;
}

function isCapabilityTag(id) {
  return typeof id === 'string' && CAPABILITY_TAG.test(id);
}

function normalizeField(f) {
  if (typeof f === 'string') return { name: f.slice(0, 80), description: '' };
  if (!f || typeof f !== 'object') return null;
  const name = text(f.name, 80);
  return name ? { name, description: text(f.description, 300), ...(f.required === true ? { required: true } : {}) } : null;
}

/** Compile host-supplied detection hints. Patterns are plain strings matched as whole words; regex syntax is not accepted. */
function normalizeDetect(d) {
  const src = d && typeof d === 'object' ? d : {};
  return {
    terms: list(src.terms, 60, 120),
    requirement_ids: list(src.requirement_ids, 60, 200),
    files: list(src.files, 60, 200),
    host_capabilities: list(src.host_capabilities, 60, 120),
  };
}

function normalizeDefinition(input, { status = 'authoritative' } = {}) {
  if (!input || typeof input !== 'object') throw skillError('CAPABILITY_INVALID', 'Capability definition must be an object.');
  const id = String(input.id || '').trim();
  if (!isCapabilityTag(id)) throw skillError('CAPABILITY_INVALID', `Invalid capability tag: ${id || '(empty)'}`);
  const version = parseContractVersion(input.version || '1.0');
  if (!version) throw skillError('CAPABILITY_INVALID', `Invalid contract version on ${id}: ${input.version}`);
  const access = list(input.access || ['read'], 2, 10).map((a) => a.toLowerCase());
  for (const a of access) if (!ACCESS.includes(a)) throw skillError('CAPABILITY_INVALID', `Invalid access on ${id}: ${a}`);
  const aliases = list(input.aliases, 20, 120).map((a) => a.toLowerCase());
  for (const a of aliases) if (!isCapabilityTag(a) && !/^[a-z0-9][a-z0-9 ._:/-]{0,119}$/.test(a)) throw skillError('CAPABILITY_INVALID', `Invalid alias on ${id}: ${a}`);
  const data = input.data && typeof input.data === 'object' ? input.data : {};
  const dataMode = data.mode && DATA_MODES.includes(data.mode) ? data.mode : 'any';
  const deprecated = input.deprecated && typeof input.deprecated === 'object'
    ? { since: text(input.deprecated.since, 40), replaced_by: isCapabilityTag(input.deprecated.replaced_by) ? input.deprecated.replaced_by : null, note: text(input.deprecated.note, 500) }
    : (input.deprecated === true ? { since: '', replaced_by: null, note: '' } : null);
  return {
    id,
    display_name: text(input.display_name || input.name, 120) || id,
    description: text(input.description),
    category: text(input.category, 80) || 'general',
    aliases,
    version: version.text,
    inputs: (Array.isArray(input.inputs) ? input.inputs : []).map(normalizeField).filter(Boolean).slice(0, 30),
    outputs: (Array.isArray(input.outputs) ? input.outputs : []).map(normalizeField).filter(Boolean).slice(0, 30),
    operations: list(input.operations, 30, 60).map((o) => o.toLowerCase()),
    access: access.length ? access : ['read'],
    data: {
      mode: dataMode,
      granularity: list(data.granularity, 10, 40),
      max_age_days: Number.isFinite(data.max_age_days) && data.max_age_days >= 0 ? Math.floor(data.max_age_days) : null,
    },
    scope: ['global', 'account', 'site', 'resource'].includes(input.scope) ? input.scope : 'site',
    constraints: list(input.constraints, 20, 300),
    related: list(input.related, 20, 80).filter(isCapabilityTag),
    detect: normalizeDetect(input.detect),
    deprecated,
    provenance: {
      source: text(input.provenance && input.provenance.source, 120) || (status === 'authoritative' ? 'host' : 'proposal'),
      note: text(input.provenance && input.provenance.note, 300),
    },
    status,
  };
}

/**
 * Create a capability taxonomy. Hosts register definitions; proposals from untrusted sources go
 * through `propose()` and stay unverified until `approveProposal()`.
 */
function createCapabilityTaxonomy(initial = [], options = {}) {
  const defs = new Map();
  const aliasIndex = new Map();
  const proposals = new Map();
  const emitter = new EventEmitter();
  emitter.on('error', () => {});
  let revision = 0;
  const changed = (reason, detail = {}) => {
    revision += 1;
    emitter.emit('change', { source: 'taxonomy', reason, revision, ...detail });
  };

  const indexAliases = (def) => {
    for (const a of def.aliases) {
      const owner = aliasIndex.get(a);
      if (owner && owner !== def.id) throw skillError('CAPABILITY_CONFLICT', `Alias "${a}" of ${def.id} is already used by ${owner}.`);
      if (defs.has(a) && a !== def.id) throw skillError('CAPABILITY_CONFLICT', `Alias "${a}" of ${def.id} is the id of another capability.`);
    }
    if (aliasIndex.has(def.id) && aliasIndex.get(def.id) !== def.id) throw skillError('CAPABILITY_CONFLICT', `Capability id ${def.id} is already an alias of ${aliasIndex.get(def.id)}.`);
    for (const a of def.aliases) aliasIndex.set(a, def.id);
  };

  const taxonomy = {
    /** Register or replace a host definition. Replacing a definition is a contract change and triggers rematching. */
    register(input) {
      const def = normalizeDefinition(input, { status: 'authoritative' });
      const previous = defs.get(def.id);
      if (previous) for (const a of previous.aliases) aliasIndex.delete(a);
      try { indexAliases(def); } catch (err) {
        if (previous) for (const a of previous.aliases) aliasIndex.set(a, previous.id);
        throw err;
      }
      defs.set(def.id, def);
      proposals.delete(def.id);
      changed(previous ? 'capability_contract_changed' : 'capability_registered', { capability: def.id, version: def.version });
      return clone(def);
    },
    unregister(id) {
      const def = defs.get(String(id));
      if (!def) return false;
      for (const a of def.aliases) aliasIndex.delete(a);
      defs.delete(def.id);
      changed('capability_removed', { capability: def.id });
      return true;
    },
    get(id) {
      const d = defs.get(taxonomy.canonicalId(id));
      return d ? clone(d) : null;
    },
    has(id) { return defs.has(taxonomy.canonicalId(id)); },
    /** Map an id or alias to its canonical id. Unknown ids are returned unchanged. */
    canonicalId(id) {
      const key = String(id || '').trim().toLowerCase();
      if (defs.has(key)) return key;
      return aliasIndex.get(key) || key;
    },
    /**
     * Resolve an id to a definition, following deprecation links (at most 5 hops).
     * Returns `{ id, definition, deprecated_from: [...] , known, proposal }`.
     */
    resolve(id) {
      let current = taxonomy.canonicalId(id);
      const chain = [];
      for (let i = 0; i < 5; i++) {
        const d = defs.get(current);
        if (!d) break;
        if (d.deprecated && d.deprecated.replaced_by && defs.has(taxonomy.canonicalId(d.deprecated.replaced_by)) && !chain.includes(current)) {
          chain.push(current);
          current = taxonomy.canonicalId(d.deprecated.replaced_by);
          continue;
        }
        return { id: d.id, definition: clone(d), deprecated_from: chain, known: true, proposal: null };
      }
      const p = proposals.get(current);
      return { id: current, definition: null, deprecated_from: chain, known: false, proposal: p ? clone(p) : null };
    },
    list({ category = null, includeDeprecated = true } = {}) {
      return [...defs.values()]
        .filter((d) => (!category || d.category === category) && (includeDeprecated || !d.deprecated))
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map(clone);
    },
    categories() {
      return [...new Set([...defs.values()].map((d) => d.category))].sort();
    },
    /**
     * Record an unverified tag proposed by discovery or an agent. It never becomes authoritative by
     * itself, never matches a tool and never grants anything. Returns the stored proposal.
     */
    propose(input, { origin = 'agent', evidence = [] } = {}) {
      const raw = String((input && input.id) || '').trim().toLowerCase();
      if (!isCapabilityTag(raw)) throw skillError('CAPABILITY_INVALID', `Invalid proposed tag: ${raw.slice(0, 80) || '(empty)'}`);
      const id = taxonomy.canonicalId(raw);
      if (defs.has(id)) return { ...clone(defs.get(id)), already_registered: true };
      const existing = proposals.get(id);
      const record = existing || {
        id,
        display_name: text(input.display_name || input.name, 120) || id,
        description: text(input.description, 500),
        category: text(input.category, 80) || 'proposed',
        status: 'unverified',
        origins: [],
        evidence: [],
        first_seen: options.now ? new Date(typeof options.now === 'function' ? options.now() : options.now).toISOString() : new Date().toISOString(),
      };
      if (!record.origins.includes(origin)) record.origins.push(String(origin).slice(0, 40));
      for (const e of Array.isArray(evidence) ? evidence : []) {
        if (record.evidence.length >= 10) break;
        record.evidence.push(text(typeof e === 'string' ? e : JSON.stringify(e), 300));
      }
      proposals.set(id, record);
      return clone(record);
    },
    proposals() { return [...proposals.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map(clone); },
    /** Host review: turn a proposal into an authoritative definition (the host supplies the final contract). */
    approveProposal(id, definition = {}) {
      const key = taxonomy.canonicalId(id);
      const p = proposals.get(key);
      if (!p) throw skillError('CAPABILITY_INVALID', `No proposal ${key}.`);
      const def = taxonomy.register({ display_name: p.display_name, description: p.description, category: p.category, ...definition, id: key, provenance: { source: 'host_review', note: `Approved proposal (${p.origins.join(', ')})` } });
      proposals.delete(key);
      return def;
    },
    rejectProposal(id) {
      const ok = proposals.delete(taxonomy.canonicalId(id));
      return ok;
    },
    fingerprint() { return `tax_${hashJson(taxonomy.list()).slice(0, 32)}`; },
    revision() { return revision; },
    /** Vocabulary view for a porting agent: names and descriptions only, no tool or availability data. */
    describeForAgent() {
      return taxonomy.list({ includeDeprecated: false }).map((d) => ({ id: d.id, name: d.display_name, category: d.category, description: d.description, access: d.access, operations: d.operations, data_mode: d.data.mode }));
    },
    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn); },
    toJSON() { return { definitions: taxonomy.list(), proposals: taxonomy.proposals() }; },
  };
  for (const def of Array.isArray(initial) ? initial : []) taxonomy.register(def);
  revision = 0;
  return taxonomy;
}

function isTaxonomy(value) {
  return !!(value && typeof value.resolve === 'function' && typeof value.canonicalId === 'function' && typeof value.propose === 'function');
}

module.exports = {
  createCapabilityTaxonomy,
  isTaxonomy,
  isCapabilityTag,
  contractSatisfies,
  parseContractVersion,
  normalizeCapabilityDefinition: normalizeDefinition,
  CAPABILITY_ACCESS: ACCESS,
  CAPABILITY_DATA_MODES: DATA_MODES,
};
