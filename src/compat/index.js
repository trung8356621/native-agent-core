'use strict';

/**
 * Backward-compatibility contract (0.2.0). `snapshotPublicApi()` describes the public surface in a stable,
 * comparable form; `compareSnapshots(baseline, current)` reports breaking and additive differences.
 * The accepted baseline lives in the repository (`compat/baselines/`) and is never regenerated automatically.
 */
const CONTRACT_VERSION = '1';

/** Classes whose prototype methods are part of the contract. */
const CONTRACT_CLASSES = ['NativeAgent', 'ProviderAuthManager', 'SecuredConnection', 'McpRegistry', 'AcpConnection', 'AcpProxyConnection', 'ToolMonitor'];
/** Constant collections whose values are part of the contract (values may only be added). */
const CONTRACT_CONSTANTS = [
  'SESSION_STATES', 'EVENT_TYPES', 'AUTH_EVENTS', 'ERROR_CODES', 'INSTALLATION', 'AUTHENTICATION', 'AVAILABILITY',
  'SECURITY', 'AUTH_SCOPE', 'LOGOUT_SCOPE', 'SUPPORT', 'OPERATIONS', 'STATUS', 'RUN_OUTCOMES', 'BUDGET_KEYS',
];
/** Deep module paths that existing consumers import directly; kept working for the whole 0.x line. */
const LEGACY_DEEP_PATHS = [
  'src/acp/acp-client', 'src/acp/acp-proxy', 'src/acp/acp-proxy-host', 'src/acp/embedded-inputs', 'src/acp/sdk-peer',
  'src/providers/quota', 'src/providers/session-config', 'src/providers/status',
  'src/runtime/agy-environment', 'src/runtime/env', 'src/runtime/interactive-auth', 'src/runtime/process-manager', 'src/runtime/redirected-path',
];

function kindOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'function') return /^class\s/.test(Function.prototype.toString.call(value)) ? 'class' : 'function';
  return typeof value;
}

function constantValues(value) {
  if (Array.isArray(value)) return [...value].map(String).sort();
  if (value && typeof value === 'object') return Object.entries(value).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(Object.keys(v || {}).sort()) : String(v)}`).sort();
  return [];
}

function methodsOf(cls) {
  const out = new Set();
  let proto = cls && cls.prototype;
  while (proto && proto !== Object.prototype && proto.constructor && !['EventEmitter', 'Error'].includes(proto.constructor.name)) {
    for (const name of Object.getOwnPropertyNames(proto)) if (name !== 'constructor' && !name.startsWith('_')) out.add(name);
    proto = Object.getPrototypeOf(proto);
  }
  return [...out].sort();
}

/**
 * @param {object} api the package's main export
 * @param {{ requireDeep?: (rel: string) => object }} [opts]
 */
function snapshotPublicApi(api, { requireDeep = null } = {}) {
  const exportsView = {};
  for (const [name, value] of Object.entries(api).sort(([a], [b]) => a.localeCompare(b))) {
    const entry = { kind: kindOf(value) };
    if (entry.kind === 'object' && value && !CONTRACT_CONSTANTS.includes(name)) {
      entry.members = Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, kindOf(v)]));
    }
    exportsView[name] = entry;
  }
  const classes = {};
  for (const name of CONTRACT_CLASSES) if (typeof api[name] === 'function') classes[name] = methodsOf(api[name]);
  const constants = {};
  for (const name of CONTRACT_CONSTANTS) if (api[name] !== undefined) constants[name] = constantValues(api[name]);
  const deep = {};
  if (typeof requireDeep === 'function') {
    for (const rel of LEGACY_DEEP_PATHS) {
      try { deep[rel] = Object.keys(requireDeep(rel)).sort(); } catch { deep[rel] = null; }
    }
  }
  return { contract: CONTRACT_VERSION, exports: exportsView, classes, constants, deepPaths: deep };
}

/**
 * Additive changes pass; anything removed or changed in kind is breaking.
 * @returns {{ compatible: boolean, breaking: string[], additions: string[] }}
 */
function compareSnapshots(baseline, current) {
  const breaking = [];
  const additions = [];
  for (const [name, b] of Object.entries(baseline.exports || {})) {
    const c = (current.exports || {})[name];
    if (!c) { breaking.push(`export removed: ${name}`); continue; }
    if (c.kind !== b.kind) { breaking.push(`export ${name} changed kind: ${b.kind} -> ${c.kind}`); continue; }
    for (const [m, k] of Object.entries(b.members || {})) {
      const ck = (c.members || {})[m];
      if (!ck) breaking.push(`member removed: ${name}.${m}`);
      else if (ck !== k) breaking.push(`member ${name}.${m} changed kind: ${k} -> ${ck}`);
    }
    for (const m of Object.keys(c.members || {})) if (!(b.members || {})[m]) additions.push(`member added: ${name}.${m}`);
  }
  for (const name of Object.keys(current.exports || {})) if (!(baseline.exports || {})[name]) additions.push(`export added: ${name}`);
  for (const [cls, methods] of Object.entries(baseline.classes || {})) {
    const cur = (current.classes || {})[cls] || [];
    for (const m of methods) if (!cur.includes(m)) breaking.push(`method removed: ${cls}.${m}`);
    for (const m of cur) if (!methods.includes(m)) additions.push(`method added: ${cls}.${m}`);
  }
  for (const [name, values] of Object.entries(baseline.constants || {})) {
    const cur = (current.constants || {})[name];
    if (!cur) { breaking.push(`constant removed: ${name}`); continue; }
    for (const v of values) if (!cur.includes(v)) breaking.push(`constant value removed or changed: ${name} ${v}`);
    for (const v of cur) if (!values.includes(v)) additions.push(`constant value added: ${name} ${v}`);
  }
  for (const [rel, names] of Object.entries(baseline.deepPaths || {})) {
    if (!names) continue;
    const cur = (current.deepPaths || {})[rel];
    if (!cur) { breaking.push(`deep path removed: ${rel}`); continue; }
    for (const n of names) if (!cur.includes(n)) breaking.push(`deep path export removed: ${rel}#${n}`);
  }
  return { compatible: breaking.length === 0, breaking, additions };
}

module.exports = { CONTRACT_VERSION, CONTRACT_CLASSES, CONTRACT_CONSTANTS, LEGACY_DEEP_PATHS, snapshotPublicApi, compareSnapshots };
