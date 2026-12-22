'use strict';

const { EventEmitter } = require('node:events');
const { skillError } = require('./errors');
const { hashJson, clone, redactSecrets } = require('./util');
const { isCapabilityTag, parseContractVersion, CAPABILITY_DATA_MODES } = require('./taxonomy');

/**
 * Tool registry. A tool is something the host can use to satisfy a capability: a native service,
 * a connector, an MCP server, a local CLI integration, a dataset import, or a product the host only
 * suggests. Only host code registers tools. Registering a tool never runs it, and the core never
 * executes tools: matching and execution authorization stay separate.
 *
 * Runtime state (connection, authorization, data availability) is kept per scope
 * (`userId` + `siteId`) so one user's or one website's state is never used for another.
 */

const TOOL_ID = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const KINDS = Object.freeze(['native', 'connector', 'mcp', 'cli', 'import', 'service', 'manual']);
const IMPLEMENTATION = Object.freeze(['implemented', 'planned', 'suggested']);
const COSTS = Object.freeze(['free', 'included', 'paid', 'unknown']);
const CONNECTIONS = Object.freeze(['connected', 'disconnected', 'expired', 'not_configured', 'error', 'not_required', 'unknown']);
const SCOPE_ANY = '*';

function text(v, max = 1000) { return typeof v === 'string' ? redactSecrets(v).slice(0, max) : ''; }
function list(v, max = 30, len = 300) { return Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string' && x.trim()).map((x) => redactSecrets(x.trim()).slice(0, len)))].slice(0, max) : []; }

function safeUrl(u) {
  if (typeof u !== 'string' || !u) return null;
  try {
    const url = new URL(u);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.toString().slice(0, 300);
  } catch { return null; }
}

function normalizeProvide(p, toolId) {
  if (!p || typeof p !== 'object') throw skillError('TOOL_INVALID', `Tool ${toolId}: provides entries must be objects.`);
  const capability = String(p.capability || '').trim().toLowerCase();
  if (!isCapabilityTag(capability)) throw skillError('TOOL_INVALID', `Tool ${toolId}: invalid capability tag ${capability || '(empty)'}.`);
  const version = parseContractVersion(p.version || '1.0');
  if (!version) throw skillError('TOOL_INVALID', `Tool ${toolId}: invalid contract version for ${capability}.`);
  const data = p.data && typeof p.data === 'object' ? p.data : {};
  const access = list(p.access || ['read'], 2, 10).map((a) => a.toLowerCase()).filter((a) => a === 'read' || a === 'write');
  return {
    capability,
    version: version.text,
    operations: list(p.operations, 30, 60).map((o) => o.toLowerCase()),
    access: access.length ? access : ['read'],
    data: {
      mode: CAPABILITY_DATA_MODES.includes(data.mode) ? data.mode : 'any',
      granularity: list(data.granularity, 10, 40),
    },
    quality: ['full', 'partial'].includes(p.quality) ? p.quality : 'full',
    limitations: list(p.limitations, 20, 500),
    scope: ['global', 'account', 'site', 'resource'].includes(p.scope) ? p.scope : 'site',
  };
}

function normalizeTool(input) {
  if (!input || typeof input !== 'object') throw skillError('TOOL_INVALID', 'Tool must be an object.');
  const id = String(input.id || '').trim();
  if (!TOOL_ID.test(id)) throw skillError('TOOL_INVALID', `Invalid tool id: ${id || '(empty)'}`);
  const provides = (Array.isArray(input.provides) ? input.provides : []).map((p) => normalizeProvide(p, id));
  if (!provides.length) throw skillError('TOOL_INVALID', `Tool ${id} provides no capability.`);
  const kind = KINDS.includes(input.kind) ? input.kind : 'service';
  const implementation = IMPLEMENTATION.includes(input.implementation) ? input.implementation : 'suggested';
  return {
    id,
    name: text(input.name, 120) || id,
    description: text(input.description),
    category: text(input.category, 80) || 'general',
    vendor: text(input.vendor, 120),
    homepage: safeUrl(input.homepage),
    kind,
    implementation,
    cost: COSTS.includes(input.cost) ? input.cost : 'unknown',
    requires_auth: input.requires_auth === true,
    permissions: list(input.permissions, 10, 40).map((p) => p.toLowerCase()),
    provides,
    limitations: list(input.limitations, 20, 500),
    configure: input.configure && typeof input.configure === 'object' && typeof input.configure.action === 'string'
      ? { action: input.configure.action.slice(0, 60), label: text(input.configure.label, 80) }
      : null,
    tags: list(input.tags, 20, 40),
  };
}

function normalizeState(input = {}, now) {
  const s = input && typeof input === 'object' ? input : {};
  const data = {};
  if (s.data && typeof s.data === 'object') {
    for (const [cap, d] of Object.entries(s.data).slice(0, 50)) {
      if (!isCapabilityTag(cap) || !d || typeof d !== 'object') continue;
      data[cap] = {
        available: d.available === true ? true : d.available === false ? false : null,
        as_of: typeof d.as_of === 'string' && !Number.isNaN(Date.parse(d.as_of)) ? new Date(d.as_of).toISOString() : null,
        reason: text(d.reason, 200),
      };
    }
  }
  return {
    connection: CONNECTIONS.includes(s.connection) ? s.connection : 'unknown',
    authorized: s.authorized === true ? true : s.authorized === false ? false : null,
    granted_access: list(s.granted_access || ['read'], 2, 10).filter((a) => a === 'read' || a === 'write'),
    enabled: s.enabled !== false,
    data,
    expires_at: typeof s.expires_at === 'string' && !Number.isNaN(Date.parse(s.expires_at)) ? new Date(s.expires_at).toISOString() : null,
    message: text(s.message, 300),
    checked_at: typeof s.checked_at === 'string' ? s.checked_at.slice(0, 40) : new Date(typeof now === 'function' ? now() : (now || Date.now())).toISOString(),
  };
}

function scopeKey({ userId = SCOPE_ANY, siteId = SCOPE_ANY } = {}) {
  const u = userId == null || userId === '' ? SCOPE_ANY : String(userId).slice(0, 120);
  const s = siteId == null || siteId === '' ? SCOPE_ANY : String(siteId).slice(0, 120);
  return `${u}|${s}`;
}

/** Create a tool registry. `initial` is a list of tool definitions supplied by host code. */
function createToolRegistry(initial = [], options = {}) {
  const tools = new Map();
  const states = new Map(); // toolId -> Map(scopeKey -> state)
  const emitter = new EventEmitter();
  emitter.on('error', () => {});
  let revision = 0;
  const changed = (reason, detail) => {
    revision += 1;
    emitter.emit('change', { source: 'tools', reason, revision, ...detail });
  };
  const registry = {
    register(input) {
      const tool = normalizeTool(input);
      const prev = tools.get(tool.id);
      tools.set(tool.id, tool);
      changed(prev ? 'tool_updated' : 'tool_registered', { tool: tool.id });
      return clone(tool);
    },
    unregister(id) {
      const ok = tools.delete(String(id));
      states.delete(String(id));
      if (ok) changed('tool_removed', { tool: String(id) });
      return ok;
    },
    get(id) { const t = tools.get(String(id)); return t ? clone(t) : null; },
    has(id) { return tools.has(String(id)); },
    list({ capability = null, category = null } = {}) {
      return [...tools.values()]
        .filter((t) => (!capability || t.provides.some((p) => p.capability === capability)) && (!category || t.category === category))
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map(clone);
    },
    /** Tools that declare a capability (canonical tag). */
    providersOf(capability) {
      return registry.list({ capability });
    },
    /**
     * Set the runtime state of a tool for a scope. `scope.userId` / `scope.siteId` default to any.
     * Reasons: connection, authorization, permission, data or site mapping changes.
     */
    setState(id, state, scope = {}) {
      if (!tools.has(String(id))) throw skillError('TOOL_INVALID', `Unknown tool ${id}.`);
      if (!states.has(String(id))) states.set(String(id), new Map());
      const key = scopeKey(scope);
      const normalized = normalizeState(state, options.now);
      const prev = states.get(String(id)).get(key);
      states.get(String(id)).set(key, normalized);
      if (!prev || hashJson({ ...prev, checked_at: null }) !== hashJson({ ...normalized, checked_at: null })) {
        changed(stateReason(prev, normalized), { tool: String(id), scope: key });
      }
      return clone(normalized);
    },
    clearState(id, scope = {}) {
      const m = states.get(String(id));
      if (m && m.delete(scopeKey(scope))) changed('tool_state_cleared', { tool: String(id), scope: scopeKey(scope) });
    },
    /** Most specific state for a scope: user+site, then user, then site, then global. Never another user's. */
    getState(id, scope = {}) {
      const m = states.get(String(id));
      if (!m) return null;
      const u = scope.userId == null || scope.userId === '' ? SCOPE_ANY : String(scope.userId);
      const s = scope.siteId == null || scope.siteId === '' ? SCOPE_ANY : String(scope.siteId);
      for (const key of [`${u}|${s}`, `${u}|${SCOPE_ANY}`, `${SCOPE_ANY}|${s}`, `${SCOPE_ANY}|${SCOPE_ANY}`]) {
        if (m.has(key)) return clone(m.get(key));
      }
      return null;
    },
    revision() { return revision; },
    fingerprint() { return `tools_${hashJson(registry.list()).slice(0, 32)}`; },
    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn); },
    toJSON() { return registry.list(); },
  };
  for (const t of Array.isArray(initial) ? initial : []) registry.register(t);
  revision = 0;
  return registry;
}

function stateReason(prev, next) {
  if (!prev) return 'tool_state_set';
  if (prev.connection !== next.connection) return next.connection === 'expired' ? 'connection_expired' : 'connection_changed';
  if (prev.authorized !== next.authorized) return 'authorization_changed';
  if (prev.granted_access.join() !== next.granted_access.join()) return 'permissions_changed';
  if (prev.enabled !== next.enabled) return 'tool_enabled_changed';
  return 'data_availability_changed';
}

function isToolRegistry(value) {
  return !!(value && typeof value.providersOf === 'function' && typeof value.getState === 'function');
}

module.exports = {
  createToolRegistry,
  isToolRegistry,
  normalizeTool,
  TOOL_KINDS: KINDS,
  TOOL_IMPLEMENTATION: IMPLEMENTATION,
  TOOL_COSTS: COSTS,
  TOOL_CONNECTIONS: CONNECTIONS,
};
