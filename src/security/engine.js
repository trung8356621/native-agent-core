'use strict';

/**
 * Application permission engine (Layer B). Decides normalized permission requests (see
 * operations.js) in a fixed order:
 *
 *   1. Mandatory provider restrictions   (provider security profile, unverifiable requests)
 *   2. Mandatory execution profile       (skill-porting rejects everything, restricted rejects shell, ...)
 *   3. Exclusions                        (sensitive defaults, application exclusions, "always deny")
 *   4. Allow rules                       (application allowlist, session grants, "always allow")
 *   5. Unknown                           (host callback when interactive; otherwise reject)
 *
 * Only `allow` and `reject` come out. Unknown requests are rejected when the run is unattended or
 * in the background, when no callback is registered, when the callback fails, times out or returns
 * something invalid, and when a resource cannot be verified.
 */

const { EventEmitter } = require('node:events');
const { OPERATIONS, ALL_OPERATIONS, PATH_OPERATIONS } = require('./operations');
const { canonicalizePath, isInside, pathKey } = require('./paths');
const { matchSensitive, mentionsSensitive } = require('./sensitive');
const { getProfile } = require('./profiles');
const { createMemoryRuleStore } = require('./rule-store');
const { securityEvent } = require('./events');

const DECISIONS = Object.freeze({ ALLOW: 'allow', EXCLUDE: 'exclude', UNKNOWN: 'unknown' });
const SCOPES = Object.freeze({ ONCE: 'once', SESSION: 'session', PERSISTENT: 'persistent' });
const LAYERS = Object.freeze({ PROVIDER: 'provider', PROFILE: 'profile', EXCLUSION: 'exclusion', ALLOW: 'allow', HOST: 'host', DEFAULT: 'default' });
const DEFAULT_TIMEOUT_MS = 120000;

class PermissionConfigError extends Error {
  constructor(message) { super(message); this.kind = 'invalid_config'; }
}

/**
 * @param {object} options
 * @param {string} options.appId
 * @param {string|(() => string|null)} [options.userId='default'] user the saved decisions belong to. A function is
 *   called on every decision (the signed-in user can change); when it returns nothing, saved decisions are neither
 *   used nor created.
 * @param {'restricted'|'skill-porting'|'standard'} [options.profile='restricted']
 * @param {Array<{effect:'allow'|'exclude', operations:string[]|'*', resources?:string[]}>} [options.rules]
 * @param {object} [options.exclusions] extra sensitive patterns ({ names, prefixes, extensions, directories, paths, match })
 * @param {object} [options.store] persistent rule store (default: in memory)
 * @param {(request, ctx) => Promise<{decision:'allow'|'deny', scope?:'once'|'session'|'persistent'}>} [options.onRequest]
 * @param {boolean} [options.interactive]
 * @param {number} [options.timeoutMs=120000]
 */
function createPermissionEngine(options = {}) {
  return new PermissionEngine(options);
}

class PermissionEngine extends EventEmitter {
  constructor(options = {}) {
    super();
    if (!options.appId || typeof options.appId !== 'string') throw new PermissionConfigError('appId is required');
    this.appId = options.appId;
    this.userSource = typeof options.userId === 'function' ? options.userId : (typeof options.userId === 'string' && options.userId ? options.userId : 'default');
    this.profile = getProfile(options.profile || 'restricted');
    this.platform = options.platform || process.platform;
    this.realpath = options.realpath;
    this.exists = options.exists;
    this.exclusions = options.exclusions && typeof options.exclusions === 'object' ? options.exclusions : {};
    this.store = options.store || createMemoryRuleStore();
    this.onRequest = typeof options.onRequest === 'function' ? options.onRequest : null;
    // Explicit `interactive: false` always wins; otherwise the engine is interactive when a callback exists
    // (its own onRequest, or a per-call ctx.onRequest supplied by a connection).
    this.interactiveOption = options.interactive !== undefined ? options.interactive === true : null;
    this.interactive = this.interactiveOption !== null ? this.interactiveOption : !!this.onRequest;
    this.timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
    this.sessionGrants = new Map();
    this.rules = (Array.isArray(options.rules) ? options.rules : []).map((r, i) => this.compileRule(r, i));
  }

  compileRule(rule, index) {
    if (!rule || typeof rule !== 'object') throw new PermissionConfigError(`rule ${index} is not an object`);
    const effect = rule.effect === 'deny' ? 'exclude' : rule.effect;
    if (effect !== 'allow' && effect !== 'exclude') throw new PermissionConfigError(`rule ${index}: effect must be allow or exclude`);
    const ops = rule.operations === '*' ? ALL_OPERATIONS.filter((o) => o !== OPERATIONS.UNKNOWN) : (Array.isArray(rule.operations) ? rule.operations : [rule.operation]).filter(Boolean);
    for (const op of ops) if (!ALL_OPERATIONS.includes(op) || op === OPERATIONS.UNKNOWN) throw new PermissionConfigError(`rule ${index}: unknown operation ${op}`);
    if (!ops.length) throw new PermissionConfigError(`rule ${index}: operations are required`);
    const resources = (Array.isArray(rule.resources) ? rule.resources : (rule.resource ? [rule.resource] : ['*'])).map((r) => this.compileResource(r, ops, index));
    return { effect, operations: ops, resources, source: rule.id || `rule-${index}` };
  }

  compileResource(pattern, ops, index) {
    if (typeof pattern !== 'string' || !pattern) throw new PermissionConfigError(`rule ${index}: invalid resource`);
    if (pattern === '*') return { any: true };
    const pathOps = ops.every((o) => PATH_OPERATIONS.includes(o));
    if (pathOps) {
      const recursive = /[\\/]\*\*$/.test(pattern);
      const base = recursive ? pattern.replace(/[\\/]\*\*$/, '') : pattern;
      let canonical;
      try { canonical = canonicalizePath(base, { platform: this.platform, realpath: this.realpath, exists: this.exists }); } catch (err) {
        throw new PermissionConfigError(`rule ${index}: resource ${pattern} is not a safe absolute path (${err.message})`);
      }
      return { type: 'path', path: canonical, recursive };
    }
    if (/^https?:\/\//i.test(pattern)) {
      let url;
      try { url = new URL(pattern.replace(/\*$/, '')); } catch { throw new PermissionConfigError(`rule ${index}: invalid URL ${pattern}`); }
      return { type: 'url', origin: url.origin, prefix: pattern.endsWith('*') ? url.href : null, href: url.href };
    }
    return { type: 'id', value: pattern.endsWith('*') ? null : pattern, prefix: pattern.endsWith('*') ? pattern.slice(0, -1) : null };
  }

  /** Does a compiled resource pattern match one request resource? */
  matches(pattern, resource) {
    if (pattern.any) return true;
    if (pattern.type === 'path') {
      if (resource.type !== 'path') return false;
      return pattern.recursive ? isInside(pattern.path, resource.value, this.platform) : pathKey(pattern.path, this.platform) === pathKey(resource.value, this.platform);
    }
    if (pattern.type === 'url') {
      if (resource.type !== 'url') return false;
      if (pattern.prefix) return resource.value.startsWith(pattern.prefix);
      return resource.origin === pattern.origin && (pattern.href === `${pattern.origin}/` || resource.value === pattern.href);
    }
    if (resource.type === 'path' || resource.type === 'url') return false;
    return pattern.prefix !== null ? String(resource.value).startsWith(pattern.prefix) : String(resource.value) === pattern.value;
  }

  resourceKey(resource) {
    return resource.type === 'path' ? pathKey(resource.value, this.platform) : `${resource.type}:${resource.value}`;
  }

  /**
   * Decide one normalized request.
   * @param {object} request from normalizeRequest()
   * @param {object} [ctx]
   * @param {string} [ctx.sessionId]
   * @param {boolean} [ctx.background]
   * @param {AbortSignal} [ctx.signal]
   * @param {(request) => string|null} [ctx.providerRestriction] Layer A check; returns a reason to reject
   * @param {Function} [ctx.onRequest] host callback for this call when the engine has none of its own
   * @param {string} [ctx.externalRunId] host run id, copied onto audit events and the callback's request view
   * @returns {Promise<{decision:'allow'|'reject', layer:string, reason:string, scope:string|null, protected:boolean}>}
   */
  async evaluate(request, ctx = {}) {
    const result = await this.decide(request, ctx);
    this.emit('event', securityEvent('permission.decided', {
      appId: this.appId, profile: this.profile.id, sessionId: ctx.sessionId || null,
      toolCallId: request && request.toolCallId, toolName: request && request.toolName, operation: request && request.operation,
      resources: ((request && request.resources) || []).map((r) => ({ type: r.type, value: r.value })),
      decision: result.decision, layer: result.layer, reason: result.reason, scope: result.scope,
      ...runIdOf(ctx),
    }));
    return result;
  }

  async decide(request, ctx) {
    const user = this.userId;
    const revoked = () => user !== this.userId || (ctx.signal && ctx.signal.aborted);
    const reject = (layer, reason, extra = {}) => ({ decision: 'reject', layer, reason, scope: null, protected: false, ...extra });
    const allow = (layer, reason, scope = null) => ({ decision: 'allow', layer, reason, scope, protected: false });
    if (!request || typeof request !== 'object') return reject(LAYERS.PROVIDER, 'invalid request');

    // 1. Provider restrictions and verification of the request itself.
    if (typeof ctx.providerRestriction === 'function') {
      let reason = null;
      try { reason = ctx.providerRestriction(request); } catch { reason = 'provider restriction check failed'; }
      if (reason) return reject(LAYERS.PROVIDER, String(reason), { protected: true });
    }
    if (!ALL_OPERATIONS.includes(request.operation) || request.operation === OPERATIONS.UNKNOWN) {
      return reject(LAYERS.PROVIDER, 'the operation could not be determined', { protected: true });
    }
    if (Array.isArray(request.problems) && request.problems.length) {
      return reject(LAYERS.PROVIDER, `the request could not be verified: ${request.problems[0]}`, { protected: true });
    }
    const resources = Array.isArray(request.resources) ? request.resources : [];
    if (!resources.length) return reject(LAYERS.PROVIDER, 'the request names no resource', { protected: true });

    // 2. Execution profile.
    if (this.profile.forbiddenOperations.includes(request.operation)) {
      return reject(LAYERS.PROFILE, `${request.operation} is not available in the ${this.profile.id} profile`, { protected: true });
    }

    // 3. Exclusions: sensitive defaults first (never overridable), then application and stored denies.
    for (const r of resources) {
      if (r.type === 'path') {
        const why = matchSensitive(r.value, this.exclusions);
        if (why) return reject(LAYERS.EXCLUSION, why, { protected: true });
      }
      if ((r.type === 'command' || r.type === 'url') && mentionsSensitive(r.value)) {
        return reject(LAYERS.EXCLUSION, 'the request refers to a protected credential or secret file', { protected: true });
      }
    }
    const stored = await this.storedRules();
    if (revoked()) return reject(LAYERS.DEFAULT, 'permission context revoked');
    for (const r of resources) {
      if (this.rules.some((rule) => rule.effect === 'exclude' && rule.operations.includes(request.operation) && rule.resources.some((p) => this.matches(p, r)))) {
        return reject(LAYERS.EXCLUSION, 'excluded by application rule');
      }
      const key = this.resourceKey(r);
      if (stored.some((s) => s.effect === 'exclude' && s.operation === request.operation && s.resource === key)) return reject(LAYERS.EXCLUSION, 'excluded by a saved decision', { scope: SCOPES.PERSISTENT });
      const grants = ctx.sessionId ? this.sessionGrants.get(ctx.sessionId) : null;
      if (grants && grants.get(this.grantKey(request.operation, key)) === 'exclude') return reject(LAYERS.EXCLUSION, 'excluded for this session', { scope: SCOPES.SESSION });
    }

    // 4. Allow rules: every resource must be covered.
    const covered = resources.map((r) => {
      if (this.rules.some((rule) => rule.effect === 'allow' && rule.operations.includes(request.operation) && rule.resources.some((p) => this.matches(p, r)))) return 'rule';
      const key = this.resourceKey(r);
      if (this.profile.allowsPersistentRules && stored.some((s) => s.effect === 'allow' && s.operation === request.operation && s.resource === key)) return SCOPES.PERSISTENT;
      const grants = ctx.sessionId ? this.sessionGrants.get(ctx.sessionId) : null;
      if (grants && grants.get(this.grantKey(request.operation, key)) === 'allow') return SCOPES.SESSION;
      return null;
    });
    if (covered.every(Boolean)) {
      const scope = covered.includes(SCOPES.SESSION) ? SCOPES.SESSION : (covered.includes(SCOPES.PERSISTENT) ? SCOPES.PERSISTENT : null);
      return allow(LAYERS.ALLOW, scope ? `allowed by a ${scope} decision` : 'allowed by application rule', scope);
    }

    // 5. Unknown.
    if (ctx.background) return reject(LAYERS.DEFAULT, 'unknown request in a background job');
    const callback = this.onRequest || (typeof ctx.onRequest === 'function' ? ctx.onRequest : null);
    const interactive = this.interactiveOption !== null ? this.interactiveOption : !!callback;
    if (!interactive || !this.profile.interactive) return reject(LAYERS.DEFAULT, 'unknown request in an unattended run');
    if (!callback) return reject(LAYERS.DEFAULT, 'no permission callback is registered');
    const answer = await this.ask(request, ctx, callback);
    if (revoked()) return reject(LAYERS.DEFAULT, 'permission context revoked');
    if (!answer) return reject(LAYERS.HOST, 'the permission callback failed, timed out or was cancelled');
    if (answer.decision !== 'allow') {
      if (answer.scope !== SCOPES.ONCE) this.remember(request, 'exclude', answer.scope, ctx);
      return reject(LAYERS.HOST, 'rejected by the host', { scope: answer.scope });
    }
    if (answer.scope !== SCOPES.ONCE) this.remember(request, 'allow', answer.scope, ctx);
    return allow(LAYERS.HOST, 'allowed by the host', answer.scope);
  }

  async ask(request, ctx, callback = this.onRequest) {
    this.emit('event', securityEvent('permission.requested', {
      appId: this.appId, sessionId: ctx.sessionId || null, toolCallId: request.toolCallId, operation: request.operation,
      resources: request.resources.map((r) => ({ type: r.type, value: r.value })),
      ...runIdOf(ctx),
    }));
    const timeoutMs = Number(ctx.timeoutMs) > 0 ? Number(ctx.timeoutMs) : this.timeoutMs;
    let timer = null;
    let onAbort = null;
    try {
      const view = Object.freeze({
        toolCallId: request.toolCallId, toolName: request.toolName, title: request.title, operation: request.operation,
        resources: request.resources.map((r) => Object.freeze({ type: r.type, value: r.value })), reason: request.reason,
        sessionId: ctx.sessionId || null,
        ...runIdOf(ctx),
        scopes: this.profile.allowsPersistentRules && this.userId ? [SCOPES.ONCE, SCOPES.SESSION, SCOPES.PERSISTENT] : [SCOPES.ONCE, SCOPES.SESSION],
      });
      const pending = Promise.resolve().then(() => ctx.signal && ctx.signal.aborted ? null : callback(view, { sessionId: ctx.sessionId || null, signal: ctx.signal || null, ...runIdOf(ctx) }));
      const guards = [new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); if (timer.unref) timer.unref(); })];
      if (ctx.signal) {
        if (ctx.signal.aborted) return null;
        guards.push(new Promise((resolve) => { onAbort = () => resolve(null); ctx.signal.addEventListener('abort', onAbort, { once: true }); }));
      }
      const raw = await Promise.race([pending.catch(() => null), ...guards]);
      return this.parseAnswer(raw);
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort && ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
    }
  }

  /** Current user for saved and session decisions, or null when none is signed in. */
  get userId() {
    if (typeof this.userSource !== 'function') return this.userSource;
    try {
      const v = this.userSource();
      return typeof v === 'string' && v ? v : null;
    } catch {
      return null;
    }
  }

  grantKey(operation, key) { return `${this.userId || '-'}|${operation}|${key}`; }

  parseAnswer(raw) {
    const value = typeof raw === 'string' ? { decision: raw } : raw;
    if (!value || typeof value !== 'object') return null;
    const decision = value.decision === 'allow' ? 'allow' : (value.decision === 'deny' || value.decision === 'reject' || value.decision === 'exclude' ? 'deny' : null);
    if (!decision) return null;
    let scope = [SCOPES.ONCE, SCOPES.SESSION, SCOPES.PERSISTENT].includes(value.scope) ? value.scope : SCOPES.ONCE;
    if (scope === SCOPES.PERSISTENT && (!this.profile.allowsPersistentRules || !this.userId)) scope = SCOPES.SESSION;
    return { decision, scope };
  }

  remember(request, effect, scope, ctx) {
    for (const r of request.resources) {
      const key = this.resourceKey(r);
      if (scope === SCOPES.SESSION && ctx.sessionId) {
        if (!this.sessionGrants.has(ctx.sessionId)) this.sessionGrants.set(ctx.sessionId, new Map());
        this.sessionGrants.get(ctx.sessionId).set(this.grantKey(request.operation, key), effect);
      } else if (scope === SCOPES.PERSISTENT) {
        const userId = this.userId;
        if (!userId) continue; // nobody signed in: nothing is saved
        try {
          Promise.resolve(this.store.add({ appId: this.appId, userId, operation: request.operation, resourceType: r.type, resource: key, effect })).catch(() => {});
        } catch { /* a store failure must not turn into an allow */ }
      }
    }
  }

  async storedRules() {
    try {
      const userId = this.userId;
      if (!userId) return [];
      const list = await this.store.list({ appId: this.appId, userId });
      return Array.isArray(list) ? list.filter((r) => r && r.appId === this.appId && r.userId === userId) : [];
    } catch {
      return [];
    }
  }

  /** Persistent rules of this application and user. */
  async listRules() { return this.storedRules(); }

  async removeRule(id) { return this.store.remove(id); }

  /** Forget session-scoped decisions (call when a session closes). */
  clearSession(sessionId) { this.sessionGrants.delete(sessionId); }

  describe() {
    return {
      appId: this.appId,
      userId: this.userId,
      profile: this.profile.id,
      interactive: this.interactive && this.profile.interactive,
      callback: !!this.onRequest,
      rules: this.rules.map((r) => ({ effect: r.effect, operations: [...r.operations], resources: r.resources.length, source: r.source })),
    };
  }
}

/** The externalRunId of an evaluation context, as an object to spread (empty when absent). */
function runIdOf(ctx) {
  return ctx && typeof ctx.externalRunId === 'string' && ctx.externalRunId ? { externalRunId: ctx.externalRunId } : {};
}

module.exports = { createPermissionEngine, PermissionEngine, PermissionConfigError, DECISIONS, SCOPES, LAYERS };
