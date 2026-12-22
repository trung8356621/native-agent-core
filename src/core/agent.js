'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { buildBuiltinProviders } = require('../providers/builtin');
const { STATUS, isUsable } = require('../providers/status');
const { catalogView, planConfigApply, selectionError } = require('../providers/session-config');
const { McpRegistry } = require('../mcp/registry');
const { createMemoryStorage, createConsoleLogger, assertAppId, defaultRedact } = require('../storage/memory');
const { envelope, normalizeProviderEvent } = require('../session/events');
const { serializePolicy } = require('../permission/policy');
const { createPermissionEngine, PermissionEngine } = require('../security/engine');
const { getProfile, describeSecurityProfile } = require('../security/profiles');
const { normalizeRequest, OPERATIONS } = require('../security/operations');
const { ToolMonitor, executedWithoutApproval, primaryViolation } = require('../security/tool-monitor');
const { createMcpToolRegistry, sessionToolCheck } = require('../security/mcp-tools');
const { snapshotTree, diffSnapshots } = require('../security/snapshot');
const { securityEvent } = require('../security/events');
const { createProviderAuth } = require('../auth/manager');
const { buildBuiltinAuthAdapters } = require('../auth');
const { codeOf } = require('../auth/errors');
const { BudgetTracker, normalizeBudget, normalizeRunId, classifyOutcome } = require('./run-control');

const SESSION_STATES = Object.freeze([
  'created', 'initializing', 'ready', 'running', 'waiting_permission',
  'completed', 'cancelled', 'failed', 'closed',
]);

/**
 * Public runtime. Product policy, prompts and MCP definitions stay with the consumer.
 */
function createAgent(options = {}) {
  return new NativeAgent(options);
}

class NativeAgent extends EventEmitter {
  constructor(options = {}) {
    super();
    this.appId = options.appId || 'app';
    assertAppId(this.appId);
    this.workspace = path.resolve(options.workspace || path.join(process.cwd(), '.native-agent-workspace', this.appId));
    this.runtimeDir = path.resolve(options.runtimeDir || path.join(this.workspace, '.runtime'));
    this.storage = options.storage || createMemoryStorage(this.appId);
    if (this.storage.appId && this.storage.appId !== this.appId) {
      const err = new Error('Storage appId does not match agent appId.');
      err.kind = 'permission_denied';
      throw err;
    }
    this.credentials = options.credentials || this.storage.credentials;
    this.logger = options.logger || createConsoleLogger();
    this.permissionPolicy = options.permissionPolicy || { allowedTools: [], autoAllowTools: false };
    this.permissionPlugin = options.permissionPlugin || null;
    this.clientInfo = options.clientInfo || { name: this.appId, title: this.appId, version: '0.1.0' };
    this.settings = typeof options.settings === 'function' ? options.settings : () => (options.providerConfig || options.settings || {});
    this.mcp = new McpRegistry({ allowedTransports: options.mcpTransports || ['http'] });
    for (const server of options.mcpServers || []) this.mcp.register(server);
    this.providers = new Map();
    const builtins = options.includeBuiltinProviders === false ? [] : buildBuiltinProviders({
      settings: this.settings,
      runtimeDir: this.runtimeDir,
      clientInfo: this.clientInfo,
      permissionPlugin: this.permissionPlugin,
      appDataDir: options.appDataDir || this.appId,
      includeMock: !!options.mockAgentPath,
      mockAgentPath: options.mockAgentPath || null,
    });
    for (const provider of [...builtins, ...(options.providers || [])]) this.registerProvider(provider);
    if (options.provider) this.defaultProviderId = typeof options.provider === 'string' ? options.provider : options.provider.id;
    this.runtimes = new Map();
    this.sessions = new Map();
    this.closed = false;
    // Execution profile for new sessions (standard = 0.1.x behavior) and the application permission engine.
    this.profile = getProfile(options.profile || 'standard').id;
    this.jobsDir = options.jobsDir ? path.resolve(options.jobsDir) : null;
    this.permissionEngine = options.permissions instanceof PermissionEngine
      ? options.permissions
      : (options.permissions && typeof options.permissions === 'object'
        ? createPermissionEngine({ appId: this.appId, profile: 'restricted', ...options.permissions })
        : null);
    if (this.permissionEngine && this.permissionEngine.appId !== this.appId) {
      throw tagged('permission_denied', 'Permission engine belongs to another application.');
    }
    this.swept = new Set();
    // Tool name → application capability id, for MCP or provider tools that implement app capabilities.
    this.appTools = options.appTools && typeof options.appTools === 'object' ? { ...options.appTools } : null;
    // Provider authentication (0.2.0): created on first use, never at construction (no process is started).
    this.authOptions = {
      includeBuiltin: options.includeBuiltinProviders !== false,
      adapters: Array.isArray(options.authAdapters) ? options.authAdapters : [],
      openExternal: typeof options.openExternal === 'function' ? options.openExternal : null,
      includeAccountIdentifiers: options.includeAccountIdentifiers === true,
      quotaHold: typeof options.quotaHold === 'function' ? options.quotaHold : null,
    };
    this.authManager = null;
  }

  /** Provider authentication manager (see docs/AUTHENTICATION.md). */
  get auth() {
    if (!this.authManager) {
      const o = this.authOptions;
      const adapters = [
        ...(o.includeBuiltin ? buildBuiltinAuthAdapters({ settings: this.settings, runtimeDir: this.runtimeDir }) : []),
        ...[...this.providers.values()].map((p) => p.auth).filter(Boolean),
        ...o.adapters,
      ];
      this.authManager = createProviderAuth({
        adapters: [],
        providers: [...this.providers.values()],
        runtimeDir: this.runtimeDir,
        openExternal: o.openExternal,
        includeAccountIdentifiers: o.includeAccountIdentifiers,
        quotaHold: o.quotaHold,
        clientInfo: this.clientInfo,
      });
      for (const a of adapters) this.authManager.registerAdapter(a);
      this.authManager.on('auth', (event) => this.emit('auth', event));
    }
    return this.authManager;
  }

  detectProvider(providerId, opts) { return this.auth.detectProvider(providerId, opts); }
  getProviderVersion(providerId, opts) { return this.auth.getProviderVersion(providerId, opts); }
  getProviderHealth(providerId, opts) { return this.auth.getProviderHealth(providerId, opts); }
  getProviderStates(opts) { return this.auth.getProviderStates(opts); }
  getAuthMethods(providerId) { return this.auth.getAuthMethods(providerId); }
  getAuthStatus(providerId, opts) { return this.auth.getAuthStatus(providerId, opts); }
  refreshAuthStatus(providerId) { return this.auth.refreshAuthStatus(providerId); }
  beginLogin(providerId, opts) { return this.auth.beginLogin(providerId, opts); }
  cancelLogin(idOrProvider) { return this.auth.cancelLogin(idOrProvider); }
  logout(providerId, opts) { return this.auth.logout(providerId, opts); }
  listModels(providerId) { return this.auth.listModels(providerId); }
  getUsageStatus(providerId) { return this.auth.getUsageStatus(providerId); }
  getCompatibilityMatrix() { return this.auth.getCompatibilityMatrix(); }

  /**
   * Machine-readable security description of a provider in a profile (no verification run).
   * Use verifySecurity() for a live check.
   */
  describeSecurity({ providerId = this.defaultProviderId, profile = this.profile } = {}) {
    const provider = this.providers.get(providerId);
    const p = getProfile(profile);
    if (!provider) return describeSecurityProfile({ provider: providerId || null, profile: p.id, verification: 'unsupported', problems: [`unknown provider: ${providerId}`] });
    if (!p.secured) return describeSecurityProfile({ provider: provider.id, profile: p.id, enforcement: 'provider-default', verification: 'not_applicable' });
    const sec = provider.security;
    if (!sec || !Array.isArray(sec.profiles) || !sec.profiles.includes(p.id)) {
      return describeSecurityProfile({ provider: provider.id, profile: p.id, enforcement: 'none', verification: 'unsupported', problems: [`provider ${provider.id} has no verified ${p.id} profile`] });
    }
    return describeSecurityProfile({ provider: provider.id, profile: p.id, enforcement: sec.enforcement, verification: 'not_verified', limitations: sec.limitations || [] });
  }

  /**
   * Run the provider's security verification for a profile in a throwaway private job and clean up.
   * Never throws. `verification` is 'verified', 'failed' or 'unsupported'.
   */
  async verifySecurity({ providerId = this.defaultProviderId, profile = 'skill-porting', workspace = null } = {}) {
    const described = this.describeSecurity({ providerId, profile });
    if (described.verification !== 'not_verified') return { ...described, verified: false };
    const provider = this.providers.get(providerId);
    let job = null;
    try {
      job = await provider.security.prepareJob({ profile, workspace, baseDir: this.jobsDir, appId: this.appId });
      const result = await job.verify();
      return {
        ...describeSecurityProfile({ provider: provider.id, providerVersion: result.version || null, profile, enforcement: provider.security.enforcement, verification: result.verified ? 'verified' : 'failed', problems: result.problems || [], limitations: provider.security.limitations || [], checkedAt: result.checkedAt || null }),
        verified: result.verified === true,
      };
    } catch (err) {
      return { ...described, verification: 'failed', verified: false, problems: [`verification failed: ${defaultRedact(err && err.message ? err.message : String(err))}`] };
    } finally {
      if (job) { try { await job.cleanup(); } catch { /* best effort */ } }
    }
  }

  readSecret(id) {
    const creds = this.credentials;
    if (!creds) return null;
    if (typeof creds.get === 'function') {
      const value = creds.get(id);
      return value && typeof value.then === 'function' ? null : value;
    }
    return null;
  }

  registerProvider(provider) {
    if (!provider || !provider.id) throw tagged('unsupported', 'Provider id is required.');
    this.providers.set(provider.id, provider);
    return this.describeProvider(provider.id);
  }

  async describeProvider(providerId) {
    const provider = this.providers.get(providerId);
    if (!provider) return null;
    const availability = provider.availability ? await provider.availability() : { status: STATUS.AVAILABLE };
    return {
      id: provider.id,
      name: provider.label || provider.name || provider.id,
      runtimeType: provider.kind || 'unknown',
      availability: availability.status || 'unknown',
      authentication: availability.status === STATUS.AUTH_REQUIRED ? 'required' : (availability.status === STATUS.AVAILABLE || availability.status === STATUS.INSTALLED ? 'unknown' : availability.status),
      models: 'unknown',
      capabilities: provider.capabilities || {
        streaming: 'unknown', cancellation: 'unknown', sessionResume: 'unknown', toolCalls: 'unknown',
        mcp: 'unknown', mcpTransports: [], files: 'unknown', images: 'unknown',
      },
      reason: availability.reason || null,
    };
  }

  async listProviders() {
    const out = [];
    for (const id of this.providers.keys()) out.push(await this.describeProvider(id));
    return out;
  }

  /**
   * Check that sessions of a provider run without tools of their own (mode 'no_tools'), for work such
   * as skill porting that must not touch files, shells or the network. The provider prepares and
   * verifies its own runtime configuration for this agent's workspace. Never throws: returns
   * { verified: false, problems } when it cannot prove isolation, and callers must fail closed.
   */
  async verifyIsolation({ providerId = this.defaultProviderId, mode = 'no_tools' } = {}) {
    const base = { verified: false, mode, provider: providerId || null, workspace: this.workspace, problems: [] };
    if (mode !== 'no_tools') return { ...base, problems: [`unsupported isolation mode: ${mode}`] };
    if (this.mcp.list().length) return { ...base, problems: ['MCP servers are registered on this agent'] };
    const result = await this.verifySecurity({ providerId, profile: 'skill-porting' });
    return { ...base, ...result, mode, verified: result.verified === true, problems: result.problems || [] };
  }

  /**
   * @param {object} [opts]
   * @param {string} [opts.providerId]
   * @param {string} [opts.resumeSessionId] standard profile only
   * @param {'standard'|'restricted'|'skill-porting'} [opts.profile] defaults to the agent profile
   * @param {string} [opts.workspace] restricted profile: directory the provider works in (default: agent workspace)
   * @param {boolean} [opts.background] unknown permission requests are rejected without asking
   * @param {string} [opts.externalRunId] host run id copied onto events, audit events and outcomes
   * @param {object} [opts.budget] optional limits for all turns of the session (see BUDGET_KEYS)
   */
  async createSession({ providerId = this.defaultProviderId, resumeSessionId = null, profile = this.profile, workspace = null, background = false, externalRunId = null, budget = null } = {}) {
    this.assertOpen();
    const runId = normalizeRunId(externalRunId);
    const limits = normalizeBudget(budget);
    const provider = this.requireProvider(providerId);
    const prof = getProfile(profile);
    const availability = await provider.availability();
    if (provider.kind === 'planned' || availability.status === STATUS.POLICY_BLOCKED) {
      throw tagged('policy_blocked', availability.reason || 'Provider is policy blocked.');
    }
    // Secured profiles replace the platform risk gate with the provider's own verification; an
    // installed provider blocked only by that gate may still run once its job verifies.
    const securedUsable = prof.secured && availability.status === STATUS.SECURITY_BLOCKED && availability.installed === true;
    if (!isUsable(availability.status) && availability.status !== STATUS.AVAILABLE && !securedUsable) {
      throw tagged(availability.status || 'unavailable', availability.reason || `Provider ${providerId} is not usable.`);
    }
    if (prof.secured) {
      const sec = provider.security;
      if (!sec || !Array.isArray(sec.profiles) || !sec.profiles.includes(prof.id)) {
        throw tagged('security_blocked', `Provider ${provider.id} has no verified ${prof.id} profile.`);
      }
      if (resumeSessionId) throw tagged('unsupported', 'Secured sessions cannot resume provider sessions.');
      if (prof.id === 'skill-porting' && this.mcp.list().length) throw tagged('security_blocked', 'The skill-porting profile does not allow MCP servers.');
    }
    const session = new AgentSession(this, provider, { resumeSessionId, profile: prof.id, workspace, background, externalRunId: runId, budget: limits });
    this.sessions.set(session.id, session);
    this.publish(session, 'session.created', { state: session.state });
    await session.initialize();
    return session;
  }

  async shutdown() {
    this.closed = true;
    if (this.authManager) { try { await this.authManager.shutdown(); } catch { /* continue */ } }
    for (const session of this.sessions.values()) {
      try { await session.close(); } catch { /* continue */ }
    }
    for (const runtime of this.runtimes.values()) {
      try { runtime.conn.stop(); } catch { /* continue */ }
    }
    this.runtimes.clear();
    this.removeAllListeners();
  }

  async runtimeFor(provider) {
    const existing = this.runtimes.get(provider.id);
    if (existing && existing.conn.running) return existing.conn;
    if (existing) {
      try { existing.conn.stop(); } catch { /* replace */ }
      this.runtimes.delete(provider.id);
    }
    const detected = provider.detect ? await provider.detect() : { available: true };
    if (detected && detected.available === false) throw tagged('not_installed', 'Native runtime is not installed.');
    const conn = provider.connect(detected, () => serializePolicy(typeof this.permissionPolicy === 'function' ? this.permissionPolicy() : this.permissionPolicy));
    conn.on('exit', () => this.runtimes.delete(provider.id));
    this.runtimes.set(provider.id, { conn, detected });
    await conn.start();
    return conn;
  }

  requireProvider(providerId) {
    const id = String(providerId || '').trim();
    if (!id) throw tagged('unavailable', 'No provider selected.');
    const provider = this.providers.get(id);
    if (!provider) throw tagged('unsupported', `Unknown provider: ${id}`);
    return provider;
  }

  assertOpen() {
    if (this.closed) throw tagged('offline', 'Agent is shut down.');
  }

  publish(session, type, payload) {
    const event = envelope({
      appId: this.appId,
      sessionId: session && session.id,
      turnId: session && session.turnId,
      providerId: session && session.provider.id,
      correlationId: session && session.correlationId,
    }, type, payload);
    const runId = session && session.activeRunId;
    if (runId && event.externalRunId === undefined) event.externalRunId = runId;
    this.emit('event', event);
    if (session) session.emit('event', event);
    return event;
  }
}

class AgentSession extends EventEmitter {
  constructor(agent, provider, { resumeSessionId = null, profile = 'standard', workspace = null, background = false, externalRunId = null, budget = null } = {}) {
    super();
    this.agent = agent;
    this.provider = provider;
    this.id = crypto.randomUUID();
    this.providerSessionId = resumeSessionId;
    this.state = 'created';
    this.turnId = null;
    this.correlationId = null;
    this.running = false;
    this.listenersBound = false;
    this.conn = null;
    this.profile = profile;
    this.secured = getProfile(profile).secured;
    this.background = background === true;
    this.requestedWorkspace = workspace ? path.resolve(workspace) : null;
    this.job = null;
    this.engine = null;
    this.verification = null;
    this.turnGuard = null;
    this.ownConnection = false;
    this.externalRunId = externalRunId || null;
    this.budget = new BudgetTracker(budget || null);
    this.turnCtl = null;
    this.providerExited = false;
    this.approvalCalls = new Map();
  }

  /** The externalRunId of the running turn, or the session's default. */
  get activeRunId() {
    return (this.turnCtl && this.turnCtl.externalRunId) || this.externalRunId || null;
  }

  /** Budget counters and limits of this session (all turns). */
  budgetStatus() {
    return this.budget.status();
  }

  /** Machine-readable security state of this session. */
  get security() {
    if (!this.secured) return describeSecurityProfile({ provider: this.provider.id, profile: this.profile, verification: 'not_applicable' });
    const v = this.verification || {};
    return describeSecurityProfile({
      provider: this.provider.id, providerVersion: v.version || null, profile: this.profile,
      enforcement: this.provider.security.enforcement, verification: v.verified ? 'verified' : (this.verification ? 'failed' : 'not_verified'),
      problems: v.problems || [], limitations: this.provider.security.limitations || [], checkedAt: v.checkedAt || null,
    });
  }

  securityEvent(type, data = {}) {
    const runId = this.activeRunId;
    const event = securityEvent(type, { profile: this.profile, provider: this.provider.id, ...(runId ? { externalRunId: runId } : {}), ...data });
    this.agent.publish(this, 'security', { security: event });
    return event;
  }

  async initializeSecured() {
    const agent = this.agent;
    const sec = this.provider.security;
    if (!agent.swept.has(this.provider.id) && typeof sec.sweep === 'function') {
      agent.swept.add(this.provider.id);
      try { sec.sweep({ baseDir: agent.jobsDir, appId: agent.appId }); } catch { /* best effort */ }
    }
    if (this.profile === 'skill-porting') {
      this.engine = createPermissionEngine({ appId: agent.appId, profile: 'skill-porting', interactive: false });
    } else {
      this.engine = agent.permissionEngine || createPermissionEngine({ appId: agent.appId, profile: 'restricted', interactive: false });
      if (this.engine.profile.id !== this.profile) throw tagged('invalid_config', `The permission engine profile (${this.engine.profile.id}) does not match the session profile (${this.profile}).`);
    }
    this.sessionUser = this.engine.userId;
    this.onEngineEvent = (event) => { if (event.sessionId === this.id) agent.publish(this, 'security', { security: event }); };
    this.engine.on('event', this.onEngineEvent);
    const detected = this.provider.detect ? await this.provider.detect() : { available: true };
    if (detected && detected.available === false) throw tagged('not_installed', 'Native runtime is not installed.');
    const workspace = this.profile === 'restricted' ? (this.requestedWorkspace || agent.workspace) : null;
    this.job = await sec.prepareJob({ profile: this.profile, workspace, baseDir: agent.jobsDir, appId: agent.appId });
    this.verification = await this.job.verify();
    if (!this.verification || this.verification.verified !== true) {
      this.securityEvent('security.verification_failed', { problems: (this.verification && this.verification.problems) || [], version: this.verification && this.verification.version });
      await this.disposeJob('verification_failed');
      const err = tagged('security_blocked', `Provider security could not be verified: ${((this.verification && this.verification.problems) || []).slice(0, 3).join('; ') || 'unknown reason'}`);
      err.security = this.security;
      throw err;
    }
    this.securityEvent('security.verified', { version: this.verification.version, agents: this.verification.agents });
    const timeoutMs = this.engine.timeoutMs + 5000;
    const policy = () => ({ mode: this.profile === 'skill-porting' ? 'reject_all' : 'delegate', permissionTimeoutMs: timeoutMs });
    this.conn = this.provider.connect(detected, policy, { job: this.job });
    this.ownConnection = true;
    this.conn.on('exit', () => { if (this.turnGuard) { this.turnGuard.exited = true; this.turnGuard.abort.abort(); } });
    await this.conn.start();
    try { this.cwd = fs.realpathSync.native(this.job.cwd); } catch { this.cwd = this.job.cwd; }
  }

  async disposeJob(reason) {
    if (this.conn && this.ownConnection) {
      const child = this.conn.child || null;
      try { this.conn.stop(); } catch { /* already stopped */ }
      // Windows keeps a directory locked while a process uses it as its working directory.
      if (child && child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 5000);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    }
    if (this.engine && this.onEngineEvent) this.engine.off('event', this.onEngineEvent);
    if (this.engine) this.engine.clearSession(this.id);
    if (!this.job) return;
    const job = this.job;
    this.job = null;
    const result = await job.cleanup();
    this.securityEvent(result.removed ? 'job.cleanup' : 'job.cleanup_failed', { reason, jobId: job.id, error: result.error || null });
  }

  async initialize() {
    this.state = 'initializing';
    fs.mkdirSync(this.agent.workspace, { recursive: true });
    if (this.secured) {
      try {
        await this.initializeSecured();
      } catch (err) {
        await this.disposeJob('initialize_failed').catch(() => {});
        this.state = 'failed';
        throw err;
      }
      const mcpServers = this.agent.mcp.sessionEntries();
      this.serverNames = mcpServers.map(s => s.name);
      if (mcpServers.some((s) => s.type === 'http') && this.conn.info && this.conn.info.mcpHttp === false) {
        throw tagged('unsupported', 'Provider does not support HTTP MCP.');
      }
      const created = await this.conn.newSession({ cwd: this.cwd, mcpServers });
      this.providerSessionId = typeof created === 'string' ? created : created.sessionId;
      this.configOptions = created && created.configOptions ? created.configOptions : [];
      this.bind();
      this.state = 'ready';
      this.agent.publish(this, 'session.ready', { state: this.state, providerSessionId: this.providerSessionId, security: this.security });
      return;
    }
    this.conn = await this.agent.runtimeFor(this.provider);
    const mcpServers = this.agent.mcp.sessionEntries();
    if (mcpServers.some((s) => s.type === 'http') && this.conn.info && this.conn.info.mcpHttp === false) {
      throw tagged('unsupported', 'Provider does not support HTTP MCP.');
    }
    if (this.providerSessionId && typeof this.conn.openSession === 'function') {
      try {
        await this.conn.openSession({ sessionId: this.providerSessionId, cwd: this.agent.workspace, mcpServers });
      } catch (err) {
        if (err.kind === 'auth_required' || err.kind === 'offline') throw err;
        this.providerSessionId = null;
      }
    }
    if (!this.providerSessionId) {
      const created = await this.conn.newSession({ cwd: this.agent.workspace, mcpServers });
      this.providerSessionId = typeof created === 'string' ? created : created.sessionId;
      this.configOptions = created && created.configOptions ? created.configOptions : [];
    }
    this.bind();
    this.state = 'ready';
    this.agent.storage.sessions && this.agent.storage.sessions.save({
      id: this.id, providerId: this.provider.id, providerSessionId: this.providerSessionId, state: this.state,
    });
    this.agent.publish(this, 'session.ready', { state: this.state, providerSessionId: this.providerSessionId });
  }

  bind() {
    if (this.listenersBound || !this.conn) return;
    this.onProviderEvent = (sessionId, event) => {
      if (sessionId !== this.providerSessionId) return;
      if (this.secured && (this.closing || this.sessionUser !== this.engine.userId)) {
        if (event.type === 'approval.required') this.conn.resolvePermission(event.requestKey, false);
        if (this.running && !this.turnGuard?.halted) this.cancel();
        return;
      }
      if (this.trackRun(event) === false) return;
      if (this.secured && this.onSecuredEvent(event) === false) return;
      const mapped = normalizeProviderEvent(event);
      if (event.type === 'approval.required') this.state = 'waiting_permission';
      if (event.type === 'tool.allowed' || event.type === 'tool.blocked') this.state = this.running ? 'running' : this.state;
      this.agent.publish(this, mapped.type, { sourceType: mapped.sourceType, event });
    };
    this.conn.on('session-event', this.onProviderEvent);
    this.onConnExit = () => {
      this.providerExited = true;
      if (this.turnCtl) this.turnCtl.disconnected = true;
    };
    this.conn.on('exit', this.onConnExit);
    this.listenersBound = true;
  }

  /**
   * Budget counters and run bookkeeping for one provider event. Returns false when the event is consumed
   * (a permission request refused because the tool-call budget is spent).
   */
  trackRun(event) {
    const ctl = this.turnCtl;
    const budget = this.budget;
    switch (event.type) {
      case 'tool.started': {
        const hit = budget.toolCall(event.toolCallId);
        if (hit && ctl) this.stopForBudget(hit);
        return true;
      }
      case 'approval.required': {
        if (event.requestKey && event.toolCallId) this.approvalCalls.set(event.requestKey, event.toolCallId);
        const hit = budget.toolCall(event.toolCallId) || (ctl && ctl.cancelReason === 'budget' ? budget.exceeded : null);
        if (!hit) return true;
        budget.rejected(event.toolCallId);
        if (this.turnGuard && event.toolCallId) this.turnGuard.monitor.onPermission({ toolCallId: event.toolCallId, decision: 'reject' });
        try { this.conn.resolvePermission(event.requestKey, false); } catch { /* provider gone */ }
        if (ctl) this.stopForBudget(hit);
        return false;
      }
      case 'tool.blocked':
        // 'user' blocks echo a decision already counted where it was made (engine or resolvePermission).
        budget.rejected(event.toolCallId);
        if (event.by !== 'user') this.noteDenied(event.toolCallId);
        return true;
      case 'tool.completed': {
        const sec = this.provider.security;
        if (event.status === 'failed' && this.secured && sec && typeof sec.providerRejected === 'function' && sec.providerRejected(event)) {
          budget.rejected(event.toolCallId);
          this.noteDenied(event.toolCallId);
          return true;
        }
        const hit = budget.toolResult(event.toolCallId, event.status);
        if (hit && ctl) this.stopForBudget(hit);
        return true;
      }
      case 'usage.turn':
        budget.addUsage(event.usage);
        return true;
      default:
        return true;
    }
  }

  /** Counts one rejected permission request of the running turn, once per tool call. */
  noteDenied(toolCallId) {
    const ctl = this.turnCtl;
    if (!ctl) return;
    if (toolCallId) ctl.deniedIds.add(String(toolCallId));
    else ctl.deniedAnon += 1;
  }

  /** Resolves true once the provider process has exited, or false after `ms`. */
  waitForExit(ms) {
    if (this.providerExited || !this.conn) return Promise.resolve(this.providerExited);
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.conn.off('exit', done); resolve(this.providerExited); };
      const timer = setTimeout(done, ms);
      this.conn.once('exit', done);
    });
  }

  /** Cancels the running turn because a budget limit was reached. */
  stopForBudget(exceeded) {
    const ctl = this.turnCtl;
    if (!ctl || ctl.cancelReason) return;
    ctl.cancelReason = 'budget';
    ctl.budgetHit = exceeded;
    this.agent.publish(this, 'budget.exceeded', { budget: { ...exceeded } });
    try { this.cancel(); } catch { /* already stopping */ }
  }

  /**
   * Secured sessions: feed the tool monitor and decide permission requests with the engine.
   * Returns false for events that must not reach consumers (raw provider approvals).
   */
  onSecuredEvent(event) {
    const guard = this.turnGuard;
    if (event.type === 'tool.started' || event.type === 'tool.updated' || event.type === 'tool.completed') {
      const sec = this.provider.security;
      // Some providers refuse a tool by their own rules without asking (agy deny rules and hooks).
      if (event.type === 'tool.completed' && sec && typeof sec.providerRejected === 'function' && sec.providerRejected(event)) {
        if (guard) guard.monitor.onPermission({ toolCallId: event.toolCallId, decision: 'reject', name: event.name || null });
        this.securityEvent('permission.decided', { sessionId: this.id, toolCallId: event.toolCallId, toolName: event.name || null, decision: 'reject', layer: 'provider', reason: 'refused by the provider\'s own permission rules' });
      }
      if (guard) guard.monitor.onToolEvent(event);
      return true;
    }
    if (event.type === 'tool.blocked' && event.toolCallId) {
      if (guard) guard.monitor.onPermission({ toolCallId: event.toolCallId, decision: 'reject', name: event.name || null });
      if (this.profile === 'skill-porting' && event.request && event.by === 'policy') {
        const request = normalizeRequest(event.request, { cwd: this.cwd, mapper: this.provider.security.mapper });
        this.securityEvent('permission.decided', { sessionId: this.id, toolCallId: event.toolCallId, toolName: request.toolName, operation: request.operation, decision: 'reject', layer: 'profile', reason: 'the skill-porting profile rejects every tool request' });
      }
      return true;
    }
    if (event.type === 'tool.allowed') return true;
    if (event.type === 'approval.required') {
      this.decideSecured(event);
      return false;
    }
    return true;
  }

  async decideSecured(event) {
    const guard = this.turnGuard;
    if (!guard || guard.abort.signal.aborted || this.sessionUser !== this.engine.userId) {
      try { this.conn.resolvePermission(event.requestKey, false); } catch { /* closed */ }
      return;
    }
    let result = { decision: 'reject' };
    try {
      const request = normalizeRequest(event.request || {}, {
        cwd: this.cwd,
        mapper: this.provider.security.mapper,
        mcpServers: this.serverNames,
        appTools: this.agent.appTools || null,
        nativeTools: this.provider.security.knownTools || null,
      });
      result = await this.engine.evaluate(request, {
        sessionId: this.id,
        background: this.background,
        signal: guard ? guard.abort.signal : null,
        providerRestriction: this.provider.security.restriction,
        ...(this.activeRunId ? { externalRunId: this.activeRunId } : {}),
      });
      if (result.decision === 'allow' && guard && [OPERATIONS.FILE_WRITE, OPERATIONS.FILE_EDIT, OPERATIONS.FILE_DELETE].includes(request.operation)) {
        for (const r of request.resources) if (r.type === 'path') guard.allowedPaths.push(r.value);
      }
    } catch {
      result = { decision: 'reject' };
    }
    const allow = result.decision === 'allow' && guard === this.turnGuard && !guard.abort.signal.aborted && this.sessionUser === this.engine.userId;
    if (guard && event.toolCallId) guard.monitor.onPermission({ toolCallId: event.toolCallId, decision: allow ? 'allow' : 'reject' });
    if (!allow) {
      this.budget.rejected(event.toolCallId);
      this.noteDenied(event.toolCallId);
    }
    try { this.conn.resolvePermission(event.requestKey, allow); } catch { /* provider gone */ }
  }

  async run(args = {}) {
    if (this.closing || this.state === 'closed') throw tagged('offline', 'Session closed.');
    if (this.turnGuard || this.auditing || this.running) throw tagged('busy', 'Turn in progress.');
    if (this.secured && this.engine.userId !== this.sessionUser) throw tagged('permission_denied', 'Recreate this session after switching accounts.');
    const externalRunId = args.externalRunId === undefined || args.externalRunId === null ? this.externalRunId : normalizeRunId(args.externalRunId);
    const ctl = { externalRunId, cancelReason: null, budgetHit: null, deniedIds: new Set(), deniedAnon: 0, disconnected: this.providerExited, turnId: null };
    this.turnCtl = ctl;
    // Events of a run refused before it starts must not carry the previous turn's ids.
    this.turnId = null;
    this.correlationId = null;
    let timer = null;
    const finish = (value) => {
      const o = classifyOutcome(value, {
        externalRunId: ctl.externalRunId, turnId: ctl.turnId, denied: ctl.deniedIds.size + ctl.deniedAnon, cancelReason: ctl.cancelReason,
        disconnected: ctl.disconnected || this.providerExited, budget: ctl.budgetHit ? { ...ctl.budgetHit } : null,
      });
      const event = this.agent.publish(this, 'turn.outcome', { outcome: o, budget: this.budget.active ? this.budget.status() : null });
      // The turn's own onEvent listener is detached when the turn ends; deliver the outcome to it as well.
      if (typeof args.onEvent === 'function') { try { args.onEvent(event); } catch { /* host listener */ } }
      return o;
    };
    try {
      this.budget.start();
      const pre = this.budget.beforeTurn();
      if (pre) {
        ctl.cancelReason = 'budget';
        ctl.budgetHit = pre;
        this.agent.publish(this, 'budget.exceeded', { budget: { ...pre } });
        throw tagged('budget_exceeded', `Budget limit ${pre.limit} reached (${pre.value} of ${pre.max}).`);
      }
      const remaining = this.budget.remainingMs();
      if (remaining !== null) {
        timer = setTimeout(() => this.stopForBudget(this.budget.mark('maxDurationMs', this.budget.elapsedMs(), this.budget.limit('maxDurationMs'))), remaining);
      }
      let result;
      if (!this.secured) result = await this.runTurn(args);
      else {
        this.auditing = true;
        try { result = await this.#runSecured(args); } finally { this.auditing = false; }
      }
      result.outcome = finish(result);
      if (result.outcome.status === 'completed') this.budget.turnSucceeded();
      if (this.budget.active) result.budget = this.budget.status();
      return result;
    } catch (err) {
      if (err && typeof err === 'object') {
        // The provider's streams may close before its process reports the exit: wait briefly for that evidence.
        if (ctl.turnId && codeOf(err) === 'offline' && !this.providerExited) await this.waitForExit(500);
        const o = finish(err);
        if (ctl.turnId && ['error', 'timeout', 'provider_disconnected'].includes(o.status)) this.budget.error();
        if (!err.outcome) { try { err.outcome = o; } catch { /* frozen error */ } }
        if (this.budget.active && !err.budget) { try { err.budget = this.budget.status(); } catch { /* frozen error */ } }
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (this.turnCtl === ctl) this.turnCtl = null;
    }
  }

  async #runSecured(args) {
    if (this.running) throw tagged('busy', 'A turn is already running in this session.');
    if (!this.job) throw tagged('offline', 'Secured session has no active job.');
    const guard = {
      abort: new AbortController(),
      halted: false,
      exited: false,
      allowedPaths: [],
      violations: [],
      monitor: null,
    };
    // Host MCP tools declared for THIS session (appTools `server/tool`, server registered on the session) are
    // part of the inventory under the provider's spelling; recognition is not permission.
    const sec = this.provider.security;
    guard.monitor = new ToolMonitor({
      isKnownTool: sessionToolCheck(sec.isKnownTool, createMcpToolRegistry({ servers: this.serverNames || [], appTools: this.agent.appTools || null }), { isDenied: sec.isDeniedTool, nativeTools: sec.knownTools }),
      onViolation: (v) => {
        if (v.type === 'tool.unexpected' && v.permission !== 'none' && !v.statuses.includes('completed')) return;
        guard.violations.push(v);
        if (!guard.halted) { guard.halted = true; guard.abort.abort(); this.cancel(); }
      },
    });
    // The library's own runtime directory (ACP trace) may sit inside the workspace; it is not provider output.
    // The snapshot walks the canonical (long) path; ignore the runtime folder in every form it may be given in
    // (Windows 8.3 short names such as C:\Users\RUNNER~1, junctions).
    const ignore = [this.agent.runtimeDir];
    try { const realRuntime = fs.realpathSync.native(this.agent.runtimeDir); if (!ignore.includes(realRuntime)) ignore.push(realRuntime); } catch { /* not created yet */ }
    const before = snapshotTree(this.cwd, { ignore });
    this.turnGuard = guard;
    let result;
    let failure = null;
    try {
      result = await this.runTurn(args);
    } catch (err) {
      failure = err;
    } finally {
      guard.abort.abort();
      this.turnGuard = null;
    }
    const evaluation = guard.monitor.evaluate();
    const critical = evaluation.violations.filter((v) => !(v.type === 'tool.unexpected' && v.permission !== 'none' && !v.statuses.includes('completed')));
    const fsDiff = diffSnapshots(before, snapshotTree(this.cwd, { ignore }), {
      allow: (rel, change) => {
        const abs = path.join(this.cwd, rel);
        return guard.allowedPaths.some((p) => samePath(p, abs) || (change === 'created' && isAncestor(abs, p)));
      },
    });
    let state = { verified: true, problems: [] };
    try { state = this.job ? await this.job.inspectState({ phase: 'after' }) : state; } catch (err) { state = { verified: null, problems: [String(err && err.message)] }; }
    // The provider's tool record covers the whole job (every turn of this session): judge only this turn's entries.
    const executed = Array.isArray(state.executed) ? state.executed : [];
    const seen = Math.min(this.executedSeen || 0, executed.length);
    this.executedSeen = executed.length;
    critical.push(...executedWithoutApproval(executed.slice(seen), evaluation.calls));
    const events = [];
    for (const v of critical) events.push(this.securityEvent(v.type, { sessionId: this.id, turnId: this.turnId, ...v }));
    for (const v of evaluation.violations.filter((x) => !critical.includes(x))) events.push(this.securityEvent(v.type, { sessionId: this.id, turnId: this.turnId, severity: 'warning', ...v }));
    if (fsDiff.changes.length) events.push(this.securityEvent('workspace.unexpected_change', { sessionId: this.id, turnId: this.turnId, changes: fsDiff.changes.slice(0, 50) }));
    if (state.verified === false) events.push(this.securityEvent('state.unexpected_change', { sessionId: this.id, turnId: this.turnId, problems: state.problems }));
    if (state.verified === null) events.push(this.securityEvent('state.not_verified', { sessionId: this.id, turnId: this.turnId, problems: state.problems }));
    const trusted = critical.length === 0 && fsDiff.changes.length === 0 && state.verified !== false;
    const security = {
      profile: this.profile,
      trusted,
      attempts: evaluation.attempts,
      calls: evaluation.calls,
      violations: critical,
      warnings: evaluation.violations.filter((x) => !critical.includes(x)),
      filesystem: { changes: fsDiff.changes.slice(0, 50), truncated: fsDiff.truncated },
      state: { status: state.status || (state.verified === null ? 'not-verified' : 'clean'), problems: state.problems || [] },
    };
    if (!trusted) {
      const primary = primaryViolation(critical, security.warnings);
      this.securityEvent('turn.discarded', { sessionId: this.id, turnId: this.turnId, reason: primary ? primary.type : (fsDiff.changes.length ? 'workspace.unexpected_change' : 'state.unexpected_change') });
      const err = tagged('security_violation', `Security enforcement could not be established for this turn (${primary ? primary.type : (fsDiff.changes.length ? 'unexpected filesystem change' : 'unexpected provider state change')}). The output was discarded.`);
      err.security = security;
      throw err;
    }
    if (this.sessionUser !== this.engine.userId) throw tagged('permission_denied', 'Account changed during turn.');
    if (failure) {
      failure.security = security;
      throw failure;
    }
    return { ...result, security };
  }

  async runTurn({ prompt, onEvent = null, signal = null, model = null, timeoutMs = 0 } = {}) {
    if (this.state === 'closed') throw tagged('offline', 'Session is closed.');
    if (this.running) throw tagged('busy', 'A turn is already running in this session.');
    const text = String(prompt || '');
    if (!text.trim()) throw tagged('unsupported', 'Prompt is empty.');
    const cancelledBeforeStart = () => ({ status: 'cancelled', text: '', turnId: crypto.randomUUID() });
    if (signal && signal.aborted) return cancelledBeforeStart();
    if (model) {
      const options = typeof this.conn.sessionConfigOptions === 'function' ? await this.conn.sessionConfigOptions(this.providerSessionId) : this.configOptions;
      const catalog = catalogView(options || []);
      const problem = selectionError(options || [], { model });
      if (problem) throw tagged('unsupported', problem);
      const steps = planConfigApply(options || [], { model });
      for (const step of steps) await this.conn.setConfigOption(this.providerSessionId, step.configId, step.value);
      void catalog;
    }
    if (this.secured && this.sessionUser !== this.engine.userId) throw tagged('permission_denied', 'Account changed.');
    if (this.closing || (signal && signal.aborted) || this.turnGuard?.abort.signal.aborted) return cancelledBeforeStart();
    this.running = true;
    this.state = 'running';
    this.turnId = crypto.randomUUID();
    this.correlationId = this.turnId;
    this.budget.turnStarted();
    if (this.turnCtl) this.turnCtl.turnId = this.turnId;
    const chunks = [];
    const forward = (event) => {
      if (event.sessionId !== this.id) return;
      if (event.type === 'message.delta' && event.event && event.event.text) chunks.push(event.event.text);
      if (typeof onEvent === 'function') onEvent(event);
    };
    this.agent.on('event', forward);
    const onAbort = () => { this.cancel(); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    let timer = null;
    try {
      const promptPromise = this.conn.prompt(this.providerSessionId, text);
      const result = timeoutMs > 0
        ? await Promise.race([promptPromise, new Promise((_, reject) => {
          timer = setTimeout(() => reject(tagged('timeout', `Turn timed out after ${timeoutMs} ms`)), timeoutMs);
        })])
        : await promptPromise;
      if (this.secured && this.sessionUser !== this.engine.userId) throw tagged('permission_denied', 'Account changed.');
      const output = chunks.join('');
      if (result === 'cancelled' || this.turnGuard?.halted || this.closing) {
        this.state = 'cancelled';
        return { status: 'cancelled', text: output, turnId: this.turnId };
      }
      this.state = 'completed';
      this.agent.publish(this, 'message.completed', { text: output });
      return { status: 'completed', text: output, turnId: this.turnId, stopReason: result };
    } catch (err) {
      if (err && err.kind === 'timeout') {
        try { this.cancel(); } catch { /* already stopping */ }
      }
      const cancelled = err && (err.kind === 'cancelled' || (signal && signal.aborted));
      this.state = cancelled ? 'cancelled' : 'failed';
      this.agent.publish(this, cancelled ? 'turn.cancelled' : 'turn.failed', { error: { kind: err.kind || 'provider_error', message: defaultRedact(err.message || String(err)) } });
      if (cancelled) return { status: 'cancelled', text: chunks.join(''), turnId: this.turnId };
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      this.agent.off('event', forward);
      this.running = false;
      if (this.closing) this.state = 'closed';
      else if (this.state === 'running' || this.state === 'waiting_permission') this.state = 'ready';
      else if (this.state !== 'closed') this.state = this.state === 'failed' || this.state === 'cancelled' || this.state === 'completed' ? 'ready' : this.state;
    }
  }

  cancel() {
    if (this.turnCtl && !this.turnCtl.cancelReason) this.turnCtl.cancelReason = 'host';
    if (this.turnGuard) {
      this.turnGuard.halted = true;
      this.turnGuard.abort.abort();
    }
    if (!this.conn || !this.providerSessionId) return false;
    return this.conn.cancel(this.providerSessionId);
  }

  resolvePermission(requestKey, allow) {
    if (this.secured || this.closing || !this.conn) return false;
    if (!allow) {
      this.budget.rejected(this.approvalCalls.get(requestKey));
      this.noteDenied(this.approvalCalls.get(requestKey));
    }
    this.approvalCalls.delete(requestKey);
    return this.conn.resolvePermission(requestKey, allow);
  }

  async close() {
    if (this.closing) return this.closing;
    this.closing = Promise.resolve().then(async () => {
      if (this.running || this.turnGuard) this.cancel();
      if (this.conn && this.onProviderEvent) this.conn.off('session-event', this.onProviderEvent);
      if (this.conn && this.onConnExit) this.conn.off('exit', this.onConnExit);
      this.listenersBound = false;
      if (this.secured) await this.disposeJob('session_closed').catch(() => {});
      this.state = 'closed';
      this.agent.sessions.delete(this.id);
      this.agent.storage.sessions && this.agent.storage.sessions.delete(this.id);
      this.agent.publish(this, 'session.closed', { state: 'closed' });
      this.removeAllListeners();
    });
    return this.closing;
  }
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isAncestor(dir, file) {
  const d = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const f = process.platform === 'win32' ? file.toLowerCase() : file;
  const rel = path.relative(d, f);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function tagged(kind, message) {
  const err = new Error(message);
  err.kind = kind;
  err.code = codeOf({ kind });
  return err;
}

module.exports = { createAgent, NativeAgent, AgentSession, SESSION_STATES };
