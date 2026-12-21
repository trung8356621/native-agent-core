'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { normalizeRequest, OPERATIONS } = require('../security/operations');
const { createMcpToolRegistry, sessionToolCheck } = require('../security/mcp-tools');
const { ToolMonitor, executedWithoutApproval } = require('../security/tool-monitor');
const { describeSecurityProfile } = require('../security/profiles');
const { securityEvent } = require('../security/events');

const TOOL_EVENTS = new Set(['tool.started', 'tool.updated', 'tool.completed']);

function tagged(kind, message) {
  const err = new Error(message);
  err.kind = kind;
  return err;
}

/**
 * A long-lived provider connection for interactive applications, run under a secured profile.
 *
 * It owns one private provider job (see `security.prepareJob`), verifies it before the first request, and
 * decides every provider permission request with a permission engine:
 *
 *   provider restriction → profile → exclusions → allow rules / earlier decisions → host callback.
 *
 * Unknown requests reach the host as `approval.required` session events that carry `permission`
 * (operation, resources, offered scopes). The host answers with
 * `resolvePermission(requestKey, { decision: 'allow'|'deny', scope: 'once'|'session'|'persistent' })`
 * (a boolean means once). Requests rejected by provider security, the profile or a mandatory exclusion are
 * never offered to the host.
 *
 * Every tool call is monitored. A tool that runs after a rejection or without any permission request
 * cancels the turn and emits a `security` session event.
 *
 * This is cooperative enforcement: the provider is trusted to ask before it uses a tool. It is not an OS
 * sandbox or process isolation.
 *
 * The connection exposes the surface of AcpProxyConnection (start, newSession, prompt, cancel,
 * resolvePermission, stop, ...) so it can replace one in an existing application.
 */
class SecuredConnection extends EventEmitter {
  /**
   * @param {object} options
   * @param {object} options.security provider security descriptor (`provider.security`)
   * @param {(runtime: object, policy: () => object) => object} options.connect returns an unstarted
   *   AcpProxyConnection-compatible connection for the job runtime and the given policy
   * @param {object} options.engine PermissionEngine whose profile is listed in `security.profiles`
   *   (not 'skill-porting'; use NativeAgent sessions for porting)
   * @param {string} [options.workspace] directory the provider works in (allow rules decide what it may touch)
   * @param {string} [options.appId]
   * @param {string} [options.jobsDir] parent directory of private jobs
   * @param {() => string[]} [options.mcpServers] extra MCP server names (servers passed to newSession are added)
   * @param {object} [options.appTools] application tool names → capability ids
   * @param {boolean} [options.background=false] reject unknown requests without asking
   * @param {number} [options.hostTimeoutMs] time the host has to answer (default: engine timeout)
   */
  constructor({ security, connect, engine, workspace = null, appId = null, jobsDir = null, mcpServers = null, appTools = null, background = false, hostTimeoutMs = null } = {}) {
    super();
    if (!security || typeof security.prepareJob !== 'function') throw tagged('invalid_config', 'A provider security descriptor is required.');
    if (typeof connect !== 'function') throw tagged('invalid_config', 'connect(runtime, policy) is required.');
    if (!engine || typeof engine.evaluate !== 'function') throw tagged('invalid_config', 'A permission engine is required.');
    const profile = engine.profile && engine.profile.id;
    if (profile === 'skill-porting' || !(security.profiles || []).includes(profile)) {
      throw tagged('invalid_config', `Provider security does not support the ${profile} profile for interactive connections.`);
    }
    this.security = security;
    this.connectFn = connect;
    this.engine = engine;
    this.profile = profile;
    this.workspace = workspace;
    this.appId = appId || engine.appId || 'app';
    if (engine.appId && engine.appId !== this.appId) throw tagged('permission_denied', 'Mismatched permission engine.');
    this.jobsDir = jobsDir;
    this.mcpServerNames = typeof mcpServers === 'function' ? mcpServers : () => [];
    this.appTools = appTools;
    this.background = background === true;
    this.hostTimeoutMs = Number(hostTimeoutMs) > 0 ? Number(hostTimeoutMs) : engine.timeoutMs;
    this.inner = null;
    this.job = null;
    this.allowedCalls = new Set();
    this.executedSeen = 0;
    this.verification = null;
    this.info = null;
    this.sessions = new Map(); // providerSessionId → { cwd, monitor }
    this.hostRequests = new Map(); // requestKey → { resolve, sessionId }
    this.hostSequence = 0;
    this.starting = null;
    this.stopped = false;
  }

  get running() { return !!(this.inner && this.inner.running); }

  get child() { return this.inner ? this.inner.child : null; }

  /** Machine-readable security description of this connection. */
  describeSecurity() {
    const v = this.verification || {};
    return describeSecurityProfile({
      provider: this.security.providerId || null,
      providerVersion: v.version || null,
      profile: this.profile,
      enforcement: this.security.enforcement,
      verification: v.verified ? 'verified' : (this.verification ? 'failed' : 'not_verified'),
      problems: v.problems || [],
      limitations: this.security.limitations || [],
      checkedAt: v.checkedAt || null,
    });
  }

  publish(sessionId, type, data = {}) {
    const event = securityEvent(type, { profile: this.profile, ...data });
    this.emit('security', event);
    if (sessionId) this.emit('session-event', sessionId, { type: 'security', security: event });
    return event;
  }

  start() {
    if (!this.starting) this.starting = this.startOnce().catch(async (err) => {
      this.starting = null;
      await this.dispose('start_failed').catch(() => {});
      throw err;
    });
    return this.starting;
  }

  async startOnce() {
    if (this.stopped) throw tagged('cancelled', 'Connection stopped.');
    if (typeof this.security.sweep === 'function') {
      try { this.security.sweep({ baseDir: this.jobsDir, appId: this.appId }); } catch { /* best effort */ }
    }
    this.job = await this.security.prepareJob({ profile: this.profile, workspace: this.workspace, baseDir: this.jobsDir, appId: this.appId });
    this.verification = await this.job.verify();
    if (!this.verification || this.verification.verified !== true) {
      const problems = (this.verification && this.verification.problems) || [];
      this.publish(null, 'security.verification_failed', { problems, version: this.verification && this.verification.version });
      const err = tagged('security_blocked', `Provider security could not be verified: ${problems.slice(0, 3).join('; ') || 'unknown reason'}`);
      err.security = this.describeSecurity();
      throw err;
    }
    this.publish(null, 'security.verified', { version: this.verification.version });
    const permissionTimeoutMs = this.hostTimeoutMs + 5000;
    this.inner = this.connectFn(this.job.runtime, () => ({ mode: 'delegate', permissionTimeoutMs }));
    this.inner.on('session-event', (sessionId, event) => this.onEvent(sessionId, event));
    this.inner.on('exit', (...args) => {
      this.failHostRequests();
      this.dispose('provider_exit').catch(() => {});
      this.emit('exit', ...args);
    });
    this.inner.on('provider-exit', (detail) => this.emit('provider-exit', detail));
    this.info = await this.inner.start();
    return this.info;
  }

  requireInner() {
    if (!this.inner) throw tagged('offline', 'Secured connection is not started.');
    return this.inner;
  }

  async newSession(options = {}) {
    const inner = this.requireInner();
    const cwd = options.cwd || this.job.cwd;
    this.checkSessionDirectory(cwd);
    const created = await inner.newSession({ ...options, cwd });
    const sessionId = typeof created === 'string' ? created : created && created.sessionId;
    const names = (Array.isArray(options.mcpServers) ? options.mcpServers : []).map((m) => m && m.name).filter(Boolean);
    this.track(sessionId, cwd, names);
    return created;
  }

  /**
   * The job was verified in its own working directory. A session directory must be that directory or
   * inside it, and the directories in between must not hold provider project configuration.
   */
  checkSessionDirectory(cwd) {
    const base = this.job.cwd;
    let real = path.resolve(cwd);
    try { real = fs.realpathSync.native(real); } catch { /* not created yet */ }
    let root = base;
    try { root = fs.realpathSync.native(base); } catch { /* keep */ }
    const rel = path.relative(root, real);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw tagged('security_blocked', 'The session directory is outside the verified workspace of this secured connection.');
    }
    if (typeof this.security.projectConfigIn !== 'function') return;
    for (let dir = real; ; dir = path.dirname(dir)) {
      if (dir === root) break;
      const found = this.security.projectConfigIn(dir);
      if (found.length) {
        this.publish(null, 'security.verification_failed', { problems: [`provider project configuration in the session directory: ${found.join(', ')}`] });
        throw tagged('security_blocked', `Provider project configuration found in the session directory (${found.join(', ')}).`);
      }
      if (path.dirname(dir) === dir) break;
    }
  }

  /**
   * Re-opens a session created by this connection (same verified job): the provider process still holds it.
   * Any other session is refused: its earlier turns ran outside this job and its checks.
   */
  async openSession(options = {}) {
    const sessionId = options && options.sessionId;
    if (sessionId && this.sessions.has(sessionId) && this.running) return { sessionId };
    throw tagged('unsupported', 'Secured connections start a new provider session instead of resuming one from elsewhere.');
  }

  track(sessionId, cwd, mcpServers = []) {
    if (!sessionId) return;
    let real = cwd;
    try { real = fs.realpathSync.native(cwd); } catch { /* keep as given */ }
    this.sessions.set(sessionId, { cwd: real, mcpServers, user: this.engine.userId, monitor: this.newMonitor(sessionId, mcpServers) });
  }

  /** Inventory = the provider's tools + the host MCP tools declared for this session (appTools, its servers only). */
  newMonitor(sessionId, mcpServers = null) {
    const state = this.sessions.get(sessionId);
    const servers = Array.isArray(mcpServers) ? mcpServers : (state ? state.mcpServers : []);
    return new ToolMonitor({
      isKnownTool: sessionToolCheck(this.security.isKnownTool || null, createMcpToolRegistry({ servers, appTools: this.appTools }), { isDenied: this.security.isDeniedTool, nativeTools: this.security.knownTools }),
      onViolation: (v) => this.onViolation(sessionId, v),
    });
  }

  onViolation(sessionId, violation) {
    this.publish(sessionId, violation.type, { sessionId, ...violation });
    const executed = violation.statuses && violation.statuses.includes('completed');
    if (violation.type === 'tool.unexpected' && !executed) return;
    // A tool ran without an allowed permission: stop the turn. The host must treat its result as untrusted.
    try { this.inner && this.inner.cancel(sessionId); } catch { /* already gone */ }
  }

  async prompt(sessionId, text, options) {
    const inner = this.requireInner();
    const state = this.sessions.get(sessionId);
    if (!state) throw tagged('invalid_session', 'Unknown session for this secured connection.');
    if (state.user !== this.engine.userId) throw tagged('permission_denied', 'Account changed.');
    if (state.controller) throw tagged('busy', 'Turn in progress.');
    state.controller = new AbortController();
    state.monitor = this.newMonitor(sessionId);
    try {
      return await inner.prompt(sessionId, text, options);
    } finally {
      state.controller.abort();
      state.controller = null;
      const evaluation = state.monitor.evaluate();
      for (const v of evaluation.violations.filter((x) => !x.confirmed)) this.publish(sessionId, v.type, { sessionId, ...v });
      const extra = await this.checkProviderState(sessionId);
      const violations = [...evaluation.violations, ...extra];
      this.emit('session-event', sessionId, {
        type: 'security.turn',
        security: { profile: this.profile, trusted: violations.length === 0, attempts: evaluation.attempts, violations },
      });
    }
  }

  /**
   * After a turn: the job's own state check, and tools the provider recorded as executed that no
   * host decision allowed (new records only; the record is shared by the connection's sessions).
   */
  async checkProviderState(sessionId) {
    const job = this.job;
    if (!job || typeof job.inspectState !== 'function') return [];
    let state;
    try { state = await job.inspectState({ phase: 'after' }); } catch (err) { state = { verified: null, problems: [String(err && err.message)] }; }
    const out = [];
    if (state.verified === false) this.publish(sessionId, 'state.unexpected_change', { sessionId, problems: state.problems || [] });
    if (state.verified === null) this.publish(sessionId, 'state.not_verified', { sessionId, problems: state.problems || [] });
    if (Array.isArray(state.executed)) {
      const fresh = state.executed.slice(this.executedSeen || 0);
      this.executedSeen = state.executed.length;
      const calls = fresh.map((e) => ({ id: e.id, kind: null, statuses: ['completed'], permission: this.allowedCalls.has(e.id) ? 'allowed' : 'none' }));
      for (const v of executedWithoutApproval(fresh, calls)) {
        out.push(v);
        this.publish(sessionId, v.type, { sessionId, ...v });
      }
    }
    return out;
  }

  onEvent(sessionId, event) {
    const state = this.sessions.get(sessionId);
    if (!event || typeof event !== 'object') return;
    if (TOOL_EVENTS.has(event.type)) {
      if (state && event.type === 'tool.completed' && typeof this.security.providerRejected === 'function' && this.security.providerRejected(event)) {
        state.monitor.onPermission({ toolCallId: event.toolCallId, decision: 'reject', name: event.name || null });
      }
      if (state) state.monitor.onToolEvent(event);
    } else if (event.type === 'tool.blocked' && event.toolCallId) {
      if (state) state.monitor.onPermission({ toolCallId: event.toolCallId, decision: 'reject', name: event.name || null });
    } else if (event.type === 'approval.required') {
      this.decide(sessionId, event);
      return; // raw provider approvals never reach the host
    }
    this.emit('session-event', sessionId, event);
  }

  async decide(sessionId, event) {
    const state = this.sessions.get(sessionId);
    const controller = state && state.controller;
    if (!controller || controller.signal.aborted || state.user !== this.engine.userId) {
      this.inner?.resolvePermission(event.requestKey, false);
      return;
    }
    let allow = false;
    let request = null;
    try {
      request = normalizeRequest(event.request || {}, {
        cwd: state ? state.cwd : (this.job && this.job.cwd),
        mapper: this.security.mapper,
        mcpServers: [...new Set([...(state ? state.mcpServers : []), ...this.mcpServerNames()])],
        appTools: this.appTools,
        nativeTools: this.security.knownTools || null,
      });
      const result = await this.engine.evaluate(request, {
        sessionId,
        signal: controller.signal,
        background: this.background,
        providerRestriction: this.security.restriction,
        onRequest: this.hostCallback,
      });
      allow = result.decision === 'allow' && !controller.signal.aborted && state.user === this.engine.userId;
    } catch {
      allow = false;
    }
    if (state.controller === controller && event.toolCallId) state.monitor.onPermission({ toolCallId: event.toolCallId, decision: allow ? 'allow' : 'reject' });
    if (allow && event.toolCallId) this.allowedCalls.add(event.toolCallId);
    try { this.inner && this.inner.resolvePermission(event.requestKey, allow); } catch { /* provider gone */ }
  }

  /**
   * Engine callback that forwards unknown requests to the host as `approval.required` session events.
   * Used when the engine has no onRequest of its own.
   */
  get hostCallback() {
    if (!this.boundHostCallback) {
      this.boundHostCallback = (view, ctx = {}) => new Promise((resolve) => {
        const sessionId = ctx.sessionId || view.sessionId;
        if (!sessionId || !this.running) { resolve(null); return; }
        const requestKey = `secured-${++this.hostSequence}`;
        this.hostRequests.set(requestKey, { resolve, sessionId });
        if (ctx.signal) ctx.signal.addEventListener('abort', () => this.answerHost(requestKey, null), { once: true });
        this.emit('session-event', sessionId, {
          type: 'approval.required',
          requestKey,
          toolCallId: view.toolCallId || null,
          tool: view.toolName || null,
          title: view.title || null,
          permission: {
            operation: view.operation,
            resources: view.resources.map((r) => ({ type: r.type, value: r.value })),
            reason: view.reason || null,
            scopes: [...view.scopes],
          },
        });
      });
    }
    return this.boundHostCallback;
  }

  answerHost(requestKey, answer) {
    const pending = this.hostRequests.get(requestKey);
    if (!pending) return false;
    this.hostRequests.delete(requestKey);
    pending.resolve(answer);
    return true;
  }

  /**
   * Host answer to an `approval.required` event.
   * @param {string} requestKey
   * @param {boolean|{decision:'allow'|'deny', scope?:'once'|'session'|'persistent'}} answer
   */
  resolvePermission(requestKey, answer) {
    const value = typeof answer === 'boolean' ? { decision: answer ? 'allow' : 'deny', scope: 'once' } : answer;
    return this.answerHost(requestKey, value || null);
  }

  failHostRequests() {
    for (const key of [...this.hostRequests.keys()]) this.answerHost(key, null);
  }

  cancel(sessionId) {
    this.sessions.get(sessionId)?.controller?.abort();
    for (const [key, pending] of this.hostRequests) if (pending.sessionId === sessionId) this.answerHost(key, null);
    return this.inner ? this.inner.cancel(sessionId) : false;
  }

  setConfigOption(sessionId, configId, value) { return this.requireInner().setConfigOption(sessionId, configId, value); }

  sessionConfigOptions(sessionId) { return this.requireInner().sessionConfigOptions(sessionId); }

  /** Secured jobs run without the user's provider login; interactive authentication is not available. */
  async authenticate() {
    throw tagged('unsupported', 'Secured connections run without the user\'s provider login.');
  }

  prepareSessionContext(sessionId, prepared) {
    return this.inner && typeof this.inner.prepareSessionContext === 'function' ? this.inner.prepareSessionContext(sessionId, prepared) : false;
  }

  stop() {
    this.stopped = true;
    this.failHostRequests();
    this.dispose('stopped').catch(() => {});
  }

  async dispose(reason) {
    for (const state of this.sessions.values()) state.controller?.abort();
    const inner = this.inner;
    this.inner = null;
    if (inner) {
      const child = inner.child || null;
      try { inner.stop(); } catch { /* already stopped */ }
      if (child && child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 5000);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    }
    for (const sessionId of this.sessions.keys()) this.engine.clearSession(sessionId);
    this.sessions.clear();
    if (!this.job) return;
    const job = this.job;
    this.job = null;
    const result = await job.cleanup();
    this.publish(null, result.removed ? 'job.cleanup' : 'job.cleanup_failed', { reason, jobId: job.id, error: result.error || null });
  }
}

function createSecuredConnection(options) {
  return new SecuredConnection(options);
}

module.exports = { SecuredConnection, createSecuredConnection, OPERATIONS };
