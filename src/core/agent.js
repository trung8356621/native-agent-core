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
const { codeOf, NativeAgentError } = require('../auth/errors');
const { ResponseCollector } = require('../session/response');
const { PERMISSION_MODES, modeOption, optionValues, currentMode } = require('../session/permission-modes');
const { BudgetTracker, normalizeBudget, normalizeRunId, classifyOutcome } = require('./run-control');

const SESSION_STATES = Object.freeze([
  'created', 'initializing', 'ready', 'running', 'waiting_permission',
  'completed', 'cancelled', 'failed', 'closed',
]);

/**
 * What createSession does when the provider cannot reopen `resumeSessionId`. 'fallback' keeps the behavior of
 * earlier releases (a new provider session), reported by `session.resume` and `session.resume_failed`.
 */
const RESUME_POLICIES = Object.freeze(['strict', 'fallback']);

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
    this.runtimeStarts = new Map();
    this.sessions = new Map();
    this.closed = false;
    this.resumePolicy = resumePolicyOf(options.resumePolicy === undefined ? 'fallback' : options.resumePolicy);
    this.personalSkills = options.personalSkills === undefined ? 'provider-default' : options.personalSkills;
    if (!['provider-default', 'disabled'].includes(this.personalSkills)) {
      throw new NativeAgentError('invalid_config', "personalSkills must be 'provider-default' or 'disabled'.");
    }
    // Durable session identities. Without a store, session records end with the session (earlier behavior).
    this.sessionStore = options.sessionStore || null;
    if (this.sessionStore && !['get', 'save', 'delete', 'list'].every((m) => typeof this.sessionStore[m] === 'function')) {
      throw new NativeAgentError('invalid_config', 'sessionStore needs get, save, delete and list.');
    }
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
   * @param {'strict'|'fallback'} [opts.resumePolicy] 'strict' throws `resume_failed` instead of opening a new session
   * @param {string} [opts.workspace] existing directory the session works in (default: agent workspace)
   * @param {'read-only'|'workspace-write'} [opts.permissionMode] standard profile; refused when it cannot be confirmed
   * @param {boolean} [opts.background] unknown permission requests are rejected without asking
   * @param {string} [opts.externalRunId] host run id copied onto events, audit events and outcomes
   * @param {object} [opts.budget] optional limits for all turns of the session (see BUDGET_KEYS)
   */
  async createSession(options = {}) {
    return this.openAgentSession(options, null);
  }

  /** Session records of this application, newest first. Needs `sessionStore`. */
  async listSavedSessions() {
    const records = await this.requireSessionStore().list({ appId: this.appId });
    return records.filter((r) => r.appId === this.appId)
      .map((r) => describeRecord(r, this.sessions.has(r.id)))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  /**
   * Reopen a saved session with its own id, provider, workspace and permission mode. Always strict: when the
   * provider cannot reopen it this throws, creates nothing, and keeps the record.
   */
  async restoreSession(id, { background = false, externalRunId = null, budget = null } = {}) {
    this.assertOpen();
    const record = await this.savedRecord(id);
    const live = this.sessions.get(record.id);
    if (live && !live.providerExited) throw tagged('busy', 'This session is already open.');
    if (live) await live.close();
    return this.openAgentSession({
      providerId: record.providerId, resumeSessionId: record.providerSessionId, resumePolicy: 'strict', profile: 'standard',
      workspace: record.workspace, permissionMode: record.permissionMode, background, externalRunId, budget,
    }, record);
  }

  /** Delete a saved session record. The provider's own history is not touched. */
  async forgetSession(id) {
    const record = await this.savedRecord(id);
    if (this.sessions.has(record.id)) throw tagged('busy', 'Close the session before forgetting it.');
    return (await this.sessionStore.delete(record.id)) !== false;
  }

  requireSessionStore() {
    if (!this.sessionStore) throw tagged('unsupported', 'No sessionStore is configured.');
    return this.sessionStore;
  }

  async savedRecord(id) {
    const record = await this.requireSessionStore().get(String(id || ''));
    if (!record || record.appId !== this.appId) throw new NativeAgentError('session_not_found', 'No saved session has this id.');
    return record;
  }

  /** Permission modes a provider supports in the standard profile, and what they do not guarantee. */
  describePermissionModes(providerId = this.defaultProviderId) {
    const spec = this.requireProvider(providerId).permissionModes;
    return { provider: providerId, modes: spec ? Object.keys(spec.modes) : [], osIsolation: false, limitations: spec ? [...(spec.limitations || [])] : [] };
  }

  /** Whether this agent hides the user's own skills from a provider, and what that does not cover. */
  describePersonalSkills(providerId = this.defaultProviderId) {
    const provider = this.requireProvider(providerId);
    const supported = typeof provider.disablePersonalSkills === 'function';
    return { provider: providerId, policy: this.personalSkills, canDisable: supported ? true : 'unknown', limitations: [...((provider.personalSkills || {}).limitations || [])] };
  }

  async openAgentSession({
    providerId = this.defaultProviderId, resumeSessionId = null, resumePolicy = this.resumePolicy, profile = this.profile, workspace = null,
    permissionMode = null, background = false, externalRunId = null, budget = null,
  }, record) {
    this.assertOpen();
    resumePolicyOf(resumePolicy);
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
    if (permissionMode !== null) requirePermissionMode(provider, prof, permissionMode);
    const folder = prof.secured || !workspace ? workspace : existingDirectory(workspace);
    if (resumeSessionId && resumePolicy === 'strict') {
      for (const other of this.sessions.values()) {
        if (other.provider.id === provider.id && other.providerSessionId === resumeSessionId && !other.providerExited) {
          throw tagged('busy', 'This provider session is already open.');
        }
      }
    }
    const session = new AgentSession(this, provider, {
      resumeSessionId, resumePolicy, profile: prof.id, workspace: folder, permissionMode, background, externalRunId: runId, budget: limits, record,
    });
    this.sessions.set(session.id, session);
    this.publish(session, 'session.created', { state: session.state });
    try {
      await session.initialize();
    } catch (err) {
      session.abandon();
      throw err;
    }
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

  /** One runtime process per provider, also when several sessions open at the same time. */
  runtimeFor(provider) {
    const starting = this.runtimeStarts.get(provider.id);
    if (starting) return starting;
    const start = this.startRuntime(provider).finally(() => this.runtimeStarts.delete(provider.id));
    this.runtimeStarts.set(provider.id, start);
    return start;
  }

  async startRuntime(provider) {
    const existing = this.runtimes.get(provider.id);
    if (existing && existing.conn.running) return existing.conn;
    if (existing) {
      try { existing.conn.stop(); } catch { /* replace */ }
      this.runtimes.delete(provider.id);
    }
    const detected = provider.detect ? await provider.detect() : { available: true };
    if (detected && detected.available === false) throw tagged('not_installed', 'Native runtime is not installed.');
    let extra;
    if (this.personalSkills === 'disabled') {
      if (typeof provider.disablePersonalSkills !== 'function') {
        throw new NativeAgentError('isolation_unavailable', `Provider ${provider.id} has no verified way to disable personal skills.`);
      }
      extra = await provider.disablePersonalSkills(detected);
      this.assertOpen();
    }
    const conn = provider.connect(detected, () => serializePolicy(typeof this.permissionPolicy === 'function' ? this.permissionPolicy() : this.permissionPolicy), extra);
    // A late exit of a replaced process must not unregister its successor.
    conn.on('exit', () => { if (this.runtimes.get(provider.id)?.conn === conn) this.runtimes.delete(provider.id); });
    this.runtimes.set(provider.id, { conn, detected });
    await conn.start();
    if (this.closed) {
      conn.stop();
      throw tagged('offline', 'Agent is shut down.');
    }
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
  constructor(agent, provider, {
    resumeSessionId = null, resumePolicy = 'fallback', profile = 'standard', workspace = null, permissionMode = null, background = false,
    externalRunId = null, budget = null, record = null,
  } = {}) {
    super();
    this.agent = agent;
    this.provider = provider;
    this.id = record ? record.id : crypto.randomUUID();
    this.record = record;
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
    this.resumePolicy = resumePolicy;
    /** How this session started: `{ requested, status: 'new'|'resumed'|'replaced', reason }`. */
    this.resume = { requested: Boolean(resumeSessionId), status: 'new', reason: null };
    this.permissionMode = permissionMode;
    this.changingMode = false;
    this.preparing = false;
  }

  /** Folder this session works in. */
  get workspace() {
    if (this.secured) return this.cwd || null;
    return this.requestedWorkspace || this.agent.workspace;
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
    if (this.providerSessionId) await this.reopen(mcpServers);
    if (!this.providerSessionId) {
      const created = await this.conn.newSession({ cwd: this.workspace, mcpServers });
      this.providerSessionId = typeof created === 'string' ? created : created.sessionId;
      this.configOptions = created && created.configOptions ? created.configOptions : [];
    }
    // A runtime may restore the permissions a session had before. Without an explicit mode it goes back to the default.
    const modes = this.provider.permissionModes;
    if (!this.permissionMode && modes && this.resume.status === 'resumed' && modeOption(modes, this.configOptions)) this.permissionMode = modes.defaultMode;
    if (this.permissionMode) await this.applyPermissionMode(this.permissionMode);
    this.bind();
    this.state = 'ready';
    this.agent.storage.sessions && this.agent.storage.sessions.save({
      id: this.id, providerId: this.provider.id, providerSessionId: this.providerSessionId, state: this.state,
    });
    await this.saveRecord();
    this.agent.publish(this, 'session.ready', {
      state: this.state, providerSessionId: this.providerSessionId, resume: { ...this.resume }, workspace: this.workspace, permissionMode: this.permissionMode,
    });
  }

  /**
   * Reopen the requested provider session. A failure is never silent: 'strict' throws, 'fallback' clears the id so
   * that a new session is opened, marks it 'replaced' and publishes `session.resume_failed`.
   */
  async reopen(mcpServers) {
    const strict = this.resumePolicy === 'strict';
    try {
      if (typeof this.conn.openSession !== 'function') throw tagged('unsupported', 'Provider cannot reopen sessions.');
      const opened = await this.conn.openSession({ sessionId: this.providerSessionId, cwd: this.workspace, mcpServers, ...(strict ? { requireCwd: true } : {}) });
      if (opened && Array.isArray(opened.configOptions)) this.configOptions = opened.configOptions;
      this.resume.status = 'resumed';
    } catch (err) {
      if (err.kind === 'auth_required' || err.kind === 'offline') throw err;
      const reason = err.kind || 'provider_error';
      this.agent.publish(this, 'session.resume_failed', { reason, message: defaultRedact(err.message || String(err)), policy: this.resumePolicy });
      if (strict) {
        throw new NativeAgentError('resume_failed', `The provider session could not be reopened: ${defaultRedact(err.message || String(err))}`, {
          details: { reason, neverPrompted: this.record ? this.record.lastTurn === null : null }, cause: err,
        });
      }
      this.resume = { requested: true, status: 'replaced', reason };
      this.providerSessionId = null;
    }
  }

  /** Change the permission mode between turns. The new mode is confirmed by the provider before this resolves. */
  async setPermissionMode(mode) {
    if (this.closing || this.state !== 'ready') throw tagged('busy', 'The permission mode can change only while the session is ready.');
    requirePermissionMode(this.provider, getProfile(this.profile), mode);
    this.state = 'initializing';
    try {
      await this.applyPermissionMode(mode);
      this.permissionMode = mode;
      await this.saveRecord();
    } finally {
      if (!this.closing) this.state = 'ready';
    }
    return mode;
  }

  /** Sets the provider's mode and reads it back. Fails closed when the provider does not confirm it. */
  async applyPermissionMode(mode) {
    const spec = this.provider.permissionModes;
    const wanted = spec.modes[mode];
    this.changingMode = true;
    try {
      let options = await this.conn.sessionConfigOptions(this.providerSessionId);
      const option = modeOption(spec, options);
      if (!option || !optionValues(option).includes(wanted)) {
        throw new NativeAgentError('permission_mode_unavailable', `The provider does not offer the ${mode} mode for this session.`);
      }
      if (option.currentValue !== wanted) options = await this.conn.setConfigOption(this.providerSessionId, spec.configId, wanted);
      if (currentMode(spec, options) !== mode) {
        throw new NativeAgentError('permission_mode_unavailable', `The provider did not confirm the ${mode} mode.`);
      }
    } finally {
      this.changingMode = false;
    }
  }

  /** The provider left the requested mode by itself: stop the turn instead of continuing with other permissions. */
  checkModeUpdate(event) {
    if (event.type !== 'config.updated' || !this.permissionMode || this.changingMode) return;
    const actual = currentMode(this.provider.permissionModes, event.configOptions);
    if (actual === this.permissionMode) return;
    this.agent.publish(this, 'session.permission_mode_changed', { expected: this.permissionMode, actual });
    if (this.running) this.cancel();
  }

  /** Identity of this session for `sessionStore`. No prompt, answer, tool input or credential is stored. */
  async saveRecord(patch = {}) {
    const store = this.agent.sessionStore;
    if (!store || this.secured) return;
    const now = new Date().toISOString();
    const previous = this.record || { createdAt: now, lastTurn: null };
    const next = {
      ...previous,
      id: this.id, appId: this.agent.appId, providerId: this.provider.id, providerSessionId: this.providerSessionId,
      workspace: this.workspace, permissionMode: this.permissionMode, updatedAt: now, ...patch,
    };
    await store.save(next);
    this.record = next;
  }

  /** Drop a session that never became ready. */
  abandon() {
    this.state = 'failed';
    if (this.conn && this.onProviderEvent) this.conn.off('session-event', this.onProviderEvent);
    if (this.conn && this.onConnExit) this.conn.off('exit', this.onConnExit);
    this.agent.sessions.delete(this.id);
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
      if (this.permissionMode) this.checkModeUpdate(event);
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
    const response = new ResponseCollector();
    let turnStatus = 'failed';
    let recorded = false;
    const forward = (event) => {
      if (event.sessionId !== this.id) return;
      response.onEvent(event.event);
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
      this.preparing = true;
      try {
        // The prompt is sent only after its start is on record, so an interrupted turn is visible after a crash.
        if (this.agent.sessionStore) {
          await this.saveRecord({ lastTurn: { turnId: this.turnId, status: 'running', startedAt: new Date().toISOString(), endedAt: null } });
          recorded = true;
        }
        if (this.permissionMode) await this.applyPermissionMode(this.permissionMode);
      } finally {
        this.preparing = false;
      }
      // The provider knows nothing of this turn yet, so a cancellation made meanwhile is honored here.
      if (this.closing || (this.turnCtl && this.turnCtl.cancelReason) || (signal && signal.aborted)) throw tagged('cancelled', 'Turn cancelled.');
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
        turnStatus = 'cancelled';
        return { status: 'cancelled', text: output, turnId: this.turnId, ...response.finish({ status: 'cancelled' }) };
      }
      this.state = 'completed';
      turnStatus = 'completed';
      const final = response.finish({ status: 'completed', stopReason: result });
      this.agent.publish(this, 'message.completed', { text: output, finalText: final.finalText, finalSource: final.finalSource, finalComplete: final.finalComplete });
      return { status: 'completed', text: output, turnId: this.turnId, stopReason: result, ...final };
    } catch (err) {
      if (err && err.kind === 'timeout') {
        try { this.cancel(); } catch { /* already stopping */ }
      }
      const cancelled = err && (err.kind === 'cancelled' || (signal && signal.aborted));
      this.state = cancelled ? 'cancelled' : 'failed';
      this.agent.publish(this, cancelled ? 'turn.cancelled' : 'turn.failed', { error: { kind: err.kind || 'provider_error', message: defaultRedact(err.message || String(err)) } });
      if (cancelled) {
        turnStatus = 'cancelled';
        return { status: 'cancelled', text: chunks.join(''), turnId: this.turnId, ...response.finish({ status: 'cancelled' }) };
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      this.agent.off('event', forward);
      if (recorded && this.record) {
        const lastTurn = { ...this.record.lastTurn, status: turnStatus, endedAt: new Date().toISOString() };
        // The answer already exists: a store failure is reported, not turned into a failed turn.
        try { await this.saveRecord({ lastTurn }); } catch (err) { this.agent.publish(this, 'session.save_failed', { message: defaultRedact(err.message || String(err)) }); }
      }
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
    if (this.preparing) return true;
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

function resumePolicyOf(value) {
  if (!RESUME_POLICIES.includes(value)) throw new NativeAgentError('invalid_config', `resumePolicy must be one of: ${RESUME_POLICIES.join(', ')}.`);
  return value;
}

/** A session never creates or guesses the user's folder. */
function existingDirectory(workspace) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw new NativeAgentError('invalid_config', 'The session workspace must be an absolute path.');
  const folder = path.resolve(workspace);
  let isDirectory = false;
  try { isDirectory = fs.statSync(folder).isDirectory(); } catch { /* reported below */ }
  if (!isDirectory) throw new NativeAgentError('workspace_unavailable', 'The session workspace does not exist or is not a directory.');
  return folder;
}

function requirePermissionMode(provider, profile, mode) {
  if (!PERMISSION_MODES.includes(mode)) throw new NativeAgentError('invalid_config', `permissionMode must be one of: ${PERMISSION_MODES.join(', ')}.`);
  if (profile.secured) throw tagged('unsupported', 'Secured profiles define their own permissions.');
  if (!provider.permissionModes || !provider.permissionModes.modes[mode]) {
    throw new NativeAgentError('permission_mode_unavailable', `Provider ${provider.id} has no ${mode} mode.`);
  }
}

/** A turn still 'running' in the record of a session that is not open was cut off by a crash or exit. */
function describeRecord(record, open) {
  const lastTurn = record.lastTurn && { ...record.lastTurn };
  if (lastTurn && lastTurn.status === 'running' && !open) lastTurn.status = 'interrupted';
  return { ...record, lastTurn, open };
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

module.exports = { createAgent, NativeAgent, AgentSession, SESSION_STATES, RESUME_POLICIES };
