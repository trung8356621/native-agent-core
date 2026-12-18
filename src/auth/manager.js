'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { INSTALLATION, AUTHENTICATION, AVAILABILITY, SECURITY, AUTH_SCOPE, LOGOUT_SCOPE, SUPPORT } = require('./states');
const { NativeAgentError, errorInfo } = require('./errors');
const { validateAuthUrl, displayUrl, redactAuthText, maskAccount } = require('./url-policy');
const { runHidden, runToEnd, ownedProcesses } = require('./cli-runner');
const { executionModes } = require('./execution-modes');
const { filteredEnv } = require('../runtime/env');

const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_STATUS_TTL_MS = 60 * 1000;

/**
 * Provider discovery, authentication and health for any host (Electron, CLI, server). No Electron, no UI:
 * the host renders the events and opens validated URLs through `openExternal`.
 */
class ProviderAuthManager extends EventEmitter {
  /**
   * @param {object} o
   * @param {object[]} [o.adapters] provider auth adapters
   * @param {object[]} [o.providers] provider descriptors (availability()/security) for the security dimension
   * @param {string} o.runtimeDir folder owned by the host application
   * @param {(url: string) => any} [o.openExternal] host callback; receives only validated https URLs
   * @param {boolean} [o.includeAccountIdentifiers=false] expose full account ids (default: masked only)
   * @param {(providerId: string) => object|null} [o.quotaHold] host-recorded quota hold for a provider
   */
  constructor({
    adapters = [], providers = [], runtimeDir, env = process.env, openExternal = null, connectAcp = null,
    includeAccountIdentifiers = false, statusTtlMs = DEFAULT_STATUS_TTL_MS, loginTimeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
    quotaHold = null, logger = null, clientInfo = null,
  } = {}) {
    super();
    if (!runtimeDir) throw new NativeAgentError('invalid_config', 'runtimeDir is required.');
    this.runtimeDir = path.resolve(runtimeDir);
    this.env = filteredEnv(env);
    this.openExternal = typeof openExternal === 'function' ? openExternal : null;
    this.connectAcp = connectAcp || defaultConnectAcp(clientInfo);
    this.includeAccountIdentifiers = includeAccountIdentifiers === true;
    this.statusTtlMs = statusTtlMs;
    this.loginTimeoutMs = loginTimeoutMs;
    this.quotaHold = typeof quotaHold === 'function' ? quotaHold : null;
    this.logger = logger;
    this.adapters = new Map();
    this.providers = new Map();
    this.cache = new Map(); // providerId -> { detect, status, at }
    this.logins = new Map(); // providerId -> handle
    for (const p of providers) if (p && p.id) this.providers.set(p.id, p);
    for (const a of adapters) this.registerAdapter(a);
  }

  registerAdapter(adapter) {
    if (!adapter || !adapter.providerId) throw new NativeAgentError('invalid_provider_config', 'Auth adapter needs a providerId.');
    for (const fn of ['detect', 'methods', 'status', 'login', 'logout']) {
      if (typeof adapter[fn] !== 'function') throw new NativeAgentError('invalid_provider_config', `Auth adapter ${adapter.providerId} is missing ${fn}().`);
    }
    this.adapters.set(adapter.providerId, adapter);
    this.cache.delete(adapter.providerId);
    return adapter.providerId;
  }

  listProviderIds() { return [...this.adapters.keys()]; }

  require(providerId) {
    const a = this.adapters.get(String(providerId || ''));
    if (!a) throw new NativeAgentError('provider_unavailable', `No authentication adapter for provider: ${providerId}`);
    return a;
  }

  entry(providerId) {
    if (!this.cache.has(providerId)) this.cache.set(providerId, {});
    return this.cache.get(providerId);
  }

  ctx(providerId, extra = {}) {
    const workDir = path.join(this.runtimeDir, 'auth', providerId);
    fs.mkdirSync(workDir, { recursive: true });
    return {
      providerId,
      env: this.env,
      runtimeDir: this.runtimeDir,
      workDir,
      run: runToEnd,
      runHidden,
      redact: redactAuthText,
      connectAcp: this.connectAcp,
      emit: () => {},
      onCancel: () => {},
      deviceCode: () => {},
      browserUrl: () => {},
      ...extra,
    };
  }

  // --- Installation ---------------------------------------------------------------------------------------

  /** Installation view: `{ status, version, compatibility, testedVersions, binary }`. Runs `--version` only. */
  async detectProvider(providerId, { refresh = false } = {}) {
    const a = this.require(providerId);
    const e = this.entry(providerId);
    if (!refresh && e.detect && Date.now() - e.detectAt < this.statusTtlMs) return e.detect;
    let view;
    try { view = await a.detect(); } catch (err) { view = { status: INSTALLATION.UNKNOWN, version: null, compatibility: 'unknown', error: errorInfo(err) }; }
    e.detect = { providerId, ...view, binary: view.binary ? path.basename(view.binary) : null };
    e.binaryPath = view.binary || null;
    e.detectAt = Date.now();
    return e.detect;
  }

  async getProviderVersion(providerId, opts) {
    const d = await this.detectProvider(providerId, opts);
    return { providerId, version: d.version || null, compatibility: d.compatibility || 'unknown', testedVersions: d.testedVersions || [], minVersion: d.minVersion || null };
  }

  // --- Authentication -------------------------------------------------------------------------------------

  publicAccount(account) {
    if (!account || !account.id) return null;
    return { display: maskAccount(account.id), kind: account.kind || null, ...(this.includeAccountIdentifiers ? { id: account.id } : {}) };
  }

  /** `{ providerId, status, required, scope, account, method, checkedAt }`. Never starts a login. */
  async getAuthStatus(providerId, { refresh = false, ignoreLogin = false } = {}) {
    const a = this.require(providerId);
    const e = this.entry(providerId);
    if (!ignoreLogin && this.logins.has(providerId)) {
      return { providerId, status: AUTHENTICATION.AUTHENTICATING, required: a.authRequired !== false, scope: a.scope || AUTH_SCOPE.GLOBAL, account: null, method: null, checkedAt: new Date().toISOString(), loginId: this.logins.get(providerId).id };
    }
    if (!refresh && e.status && Date.now() - e.statusAt < this.statusTtlMs) return e.status;
    const installation = await this.detectProvider(providerId, { refresh });
    let raw;
    if (installation.status === INSTALLATION.NOT_INSTALLED) raw = { status: AUTHENTICATION.UNKNOWN, detail: 'not_installed' };
    else {
      try { raw = await a.status(this.ctx(providerId)); } catch (err) { raw = { status: AUTHENTICATION.ERROR, error: errorInfo(err) }; }
    }
    const view = {
      providerId,
      status: raw.status || AUTHENTICATION.UNKNOWN,
      required: raw.required === false ? false : a.authRequired !== false,
      scope: a.scope || AUTH_SCOPE.GLOBAL,
      account: this.publicAccount(raw.account),
      method: raw.method || null,
      checkedAt: new Date().toISOString(),
      ...(raw.accounts ? { accounts: raw.accounts.map((x) => ({ credentialId: x.credentialId, display: maskAccount(x.id), method: x.method || null, ...(this.includeAccountIdentifiers ? { id: x.id } : {}) })) } : {}),
      ...(raw.anonymous ? { anonymous: true } : {}),
      ...(raw.warning ? { warning: raw.warning } : {}),
      ...(raw.detail ? { detail: raw.detail } : {}),
      ...(raw.error ? { error: raw.error } : {}),
    };
    e.status = view;
    e.statusAt = Date.now();
    return view;
  }

  refreshAuthStatus(providerId) {
    return this.getAuthStatus(providerId, { refresh: true });
  }

  /** Sign-in methods the provider actually offers (API-key methods are never listed). */
  async getAuthMethods(providerId) {
    const a = this.require(providerId);
    if (a.policyBlocked) return [];
    const status = await this.getAuthStatus(providerId);
    return (a.methods(status) || []).map((m) => ({
      id: m.id, kind: m.kind, label: m.label, support: m.support || SUPPORT.SUPPORTED_UNVERIFIED,
      scope: m.scope || a.scope || AUTH_SCOPE.GLOBAL, browser: m.browser || null,
    }));
  }

  publish(type, payload) {
    const event = { type, at: new Date().toISOString(), ...payload };
    this.emit('auth', event);
    if (this.logger && typeof this.logger.info === 'function') {
      const { userCode, verificationUri, url, ...rest } = event;
      try { this.logger.info('auth', { ...rest, ...(url ? { url: displayUrl(url) } : {}), ...(verificationUri ? { verificationUri: displayUrl(verificationUri) } : {}) }); } catch { /* logging only */ }
    }
    return event;
  }

  /**
   * Starts the provider's official sign-in in a hidden process. One login per provider at a time.
   * Returns `{ id, providerId, methodId, result }`; `result` resolves with the verified status or rejects with a
   * NativeAgentError (code `cancelled`, `timeout`, `auth_required`, `unexpected_prompt`, `unsafe_url`, ...).
   */
  beginLogin(providerId, { methodId = null, timeoutMs = this.loginTimeoutMs, openBrowser = true } = {}) {
    const a = this.require(providerId);
    if (a.policyBlocked) throw new NativeAgentError('policy_blocked', `${a.displayName || providerId} sign-in is not enabled in this release.`);
    const open = this.logins.get(providerId);
    if (open) throw new NativeAgentError('login_in_progress', 'A sign-in for this provider is already in progress.', { details: { loginId: open.id } });

    const id = crypto.randomUUID();
    const cancelFns = [];
    let cancelled = false;
    let timedOut = false;
    let settledMethod = methodId;
    const emit = (type, payload = {}) => this.publish(type, { providerId, loginId: id, methodId: settledMethod, ...payload });
    const fail = (err) => { for (const fn of cancelFns.splice(0)) { try { fn(); } catch { /* best effort */ } } return err; };
    let unsafe = null;
    const ctx = this.ctx(providerId, {
      timeoutMs,
      emit,
      onCancel: (fn) => { if (cancelled || timedOut) { try { fn(); } catch { /* gone */ } } else cancelFns.push(fn); },
      deviceCode: ({ userCode, verificationUri }) => {
        const v = validateAuthUrl(verificationUri, { allowedHosts: a.allowedHosts || [] });
        if (!v.ok) { unsafe = new NativeAgentError('unsafe_url', `The provider printed a sign-in address that is not on its allowlist (${v.reason}).`); fail(unsafe); return; }
        emit('auth.device_code_required', { userCode: String(userCode).slice(0, 32), verificationUri: v.url, display: v.display, transient: true });
        if (openBrowser && this.openExternal) this.safeOpen(v.url, emit);
      },
      browserUrl: (url, { opened = 'host' } = {}) => {
        const v = validateAuthUrl(url, { allowedHosts: a.allowedHosts || [] });
        if (!v.ok) { unsafe = new NativeAgentError('unsafe_url', `The provider printed a sign-in address that is not on its allowlist (${v.reason}).`); fail(unsafe); return; }
        const willOpen = opened === 'host' && openBrowser && !!this.openExternal;
        emit('auth.browser_required', { url: v.url, display: v.display, opened: opened === 'provider' ? 'provider' : (willOpen ? 'host' : 'not_opened'), transient: true });
        if (willOpen) this.safeOpen(v.url, emit);
      },
    });

    const handle = { id, providerId, methodId, startedAt: new Date().toISOString(), state: 'starting', result: null, cancel: () => this.cancelLogin(id) };
    handle.abort = () => { cancelled = true; fail(); };
    this.logins.set(providerId, handle);

    handle.result = (async () => {
      emit('auth.started', { scope: a.scope || AUTH_SCOPE.GLOBAL });
      const before = await this.getAuthStatusUnlocked(providerId);
      const methods = a.methods(before) || [];
      if (!settledMethod) {
        const real = methods.filter((m) => m.kind !== 'existing_session');
        if (real.length === 1 && !methods.some((m) => m.kind === 'existing_session')) settledMethod = real[0].id;
        else {
          emit('auth.method_required', { methods: methods.map((m) => ({ id: m.id, kind: m.kind, label: m.label, support: m.support })) });
          handle.state = 'method_required';
          return { outcome: 'method_required', providerId, methods };
        }
      }
      if (!methods.some((m) => m.id === settledMethod)) throw new NativeAgentError('unsupported', `Sign-in method not offered by the provider: ${settledMethod}`);
      handle.methodId = settledMethod;
      handle.state = 'waiting';
      let timer = null;
      const deadline = new Promise((_, reject) => {
        if (timeoutMs > 0) timer = setTimeout(() => { timedOut = true; fail(); reject(new NativeAgentError('timeout', 'Sign-in was not completed in time.')); }, timeoutMs);
      });
      try {
        await Promise.race([a.login(ctx, settledMethod), deadline]);
      } catch (err) {
        if (unsafe) throw unsafe;
        if (cancelled) throw new NativeAgentError('cancelled', 'Sign-in was cancelled.');
        if (timedOut) throw new NativeAgentError('timeout', 'Sign-in was not completed in time.');
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (cancelled) throw new NativeAgentError('cancelled', 'Sign-in was cancelled.');
      if (unsafe) throw unsafe;
      const after = await this.getAuthStatusUnlocked(providerId);
      if (after.status !== AUTHENTICATION.AUTHENTICATED) {
        throw new NativeAgentError('auth_required', 'The provider did not confirm the sign-in.', { details: { status: after.status } });
      }
      handle.state = 'authenticated';
      emit('auth.authenticated', { account: after.account, method: after.method, scope: after.scope });
      return { outcome: 'authenticated', providerId, status: after };
    })().catch((err) => {
      const info = errorInfo(err);
      handle.state = info.code === 'cancelled' ? 'cancelled' : 'failed';
      if (info.code === 'cancelled') emit('auth.cancelled', {});
      else emit('auth.failed', { error: info });
      throw err;
    }).finally(() => {
      fail();
      if (this.logins.get(providerId) === handle) this.logins.delete(providerId);
      this.cache.delete(providerId);
    });
    handle.result.catch(() => {}); // consumers that only listen to events never see an unhandled rejection
    return handle;
  }

  /** Status bypassing the "authenticating" short-circuit (used inside the login flow). */
  getAuthStatusUnlocked(providerId) {
    return this.getAuthStatus(providerId, { refresh: true, ignoreLogin: true });
  }

  safeOpen(url, emit) {
    try {
      const r = this.openExternal(url);
      if (r && typeof r.catch === 'function') r.catch(() => emit('auth.browser_required', { url, opened: 'not_opened', transient: true }));
    } catch { emit('auth.browser_required', { url, opened: 'not_opened', transient: true }); }
  }

  /** Cancels by login id or provider id. Terminates only the processes this login started. */
  cancelLogin(idOrProvider) {
    for (const [providerId, h] of this.logins) {
      if (h.id === idOrProvider || providerId === idOrProvider) { h.abort(); return true; }
    }
    return false;
  }

  activeLogins() {
    return [...this.logins.values()].map((h) => ({ id: h.id, providerId: h.providerId, methodId: h.methodId, state: h.state, startedAt: h.startedAt }));
  }

  /**
   * Logout. `scope`: 'application' (default, never touches the provider's global sign-in), 'global' (signs the
   * provider CLI out for this OS user; requires `confirmGlobal: true` when the sign-in is shared), 'revoke'
   * (provider website only).
   */
  async logout(providerId, { scope = LOGOUT_SCOPE.APPLICATION, confirmGlobal = false, credentialId = null } = {}) {
    const a = this.require(providerId);
    if (this.logins.has(providerId)) throw new NativeAgentError('busy', 'A sign-in is in progress for this provider.');
    if (!Object.values(LOGOUT_SCOPE).includes(scope)) throw new NativeAgentError('invalid_config', `Unknown logout scope: ${scope}`);
    if (scope === LOGOUT_SCOPE.GLOBAL && (a.scope || AUTH_SCOPE.GLOBAL) === AUTH_SCOPE.GLOBAL && confirmGlobal !== true) {
      throw new NativeAgentError('confirmation_required', 'This signs the provider CLI out for every application and terminal of this Windows user.', {
        details: { impact: 'global', providerId },
      });
    }
    const result = await a.logout(this.ctx(providerId), { scope, credentialId });
    this.cache.delete(providerId);
    return { providerId, ...result };
  }

  async listAccounts(providerId) {
    const a = this.require(providerId);
    if (typeof a.listAccounts !== 'function') return { supported: false, accounts: [] };
    const s = await this.getAuthStatus(providerId, { refresh: true });
    return { supported: true, accounts: s.accounts || [] };
  }

  async switchAccount(providerId, credentialId, { confirmGlobal = false } = {}) {
    const a = this.require(providerId);
    if (typeof a.switchAccount !== 'function') throw new NativeAgentError('unsupported', 'This provider switches accounts only by signing in again.');
    if ((a.scope || AUTH_SCOPE.GLOBAL) === AUTH_SCOPE.GLOBAL && confirmGlobal !== true) {
      throw new NativeAgentError('confirmation_required', 'Switching the active account affects every application that uses this provider CLI.', { details: { impact: 'global', providerId } });
    }
    const r = await a.switchAccount(this.ctx(providerId), credentialId);
    this.cache.delete(providerId);
    return { providerId, ...r };
  }

  // --- Models and usage -------------------------------------------------------------------------------------

  /** `{ supported, source, models }`. Never runs inference. `models: null` = use session discovery. */
  async listModels(providerId) {
    const a = this.require(providerId);
    if (typeof a.models !== 'function') return { providerId, supported: false, source: null, models: null };
    const models = await a.models(this.ctx(providerId));
    if (models === null) return { providerId, supported: false, source: 'session_catalog', models: null };
    this.entry(providerId).models = { at: Date.now(), count: models.length };
    return { providerId, supported: true, source: 'provider_cli', models };
  }

  /** Quota as reported by the provider; `supported: false` when the provider does not report it. Never inferred. */
  async getUsageStatus(providerId) {
    const a = this.require(providerId);
    if (typeof a.usage !== 'function') return { providerId, supported: false, availability: AVAILABILITY.UNKNOWN, groups: [] };
    const u = await a.usage(this.ctx(providerId));
    this.entry(providerId).usage = { at: Date.now(), value: u };
    return { providerId, checkedAt: new Date().toISOString(), ...u };
  }

  // --- Health ---------------------------------------------------------------------------------------------

  async securityView(providerId, installation) {
    const a = this.adapters.get(providerId);
    const p = this.providers.get(providerId);
    if (a && a.policyBlocked) return { status: SECURITY.BLOCKED, reason: 'policy_blocked', profiles: [] };
    if (!p) return { status: SECURITY.UNVERIFIED, reason: 'no_provider_descriptor', profiles: [] };
    let avail = {};
    try { avail = p.availability ? await p.availability() : {}; } catch { avail = {}; }
    if (avail.status === 'policy_blocked') return { status: SECURITY.BLOCKED, reason: 'policy_blocked', profiles: [] };
    const sec = p.security || null;
    const profiles = sec && Array.isArray(sec.profiles) ? sec.profiles : [];
    const tested = sec && Array.isArray(sec.testedVersions) ? sec.testedVersions : [];
    const standard = avail.status === 'security_blocked' ? (avail.riskAccepted ? 'risk_accepted' : 'blocked') : (avail.riskAccepted ? 'risk_accepted' : 'allowed');
    if (profiles.length && installation.version && tested.includes(installation.version)) {
      return { status: avail.status === 'security_blocked' || avail.riskAccepted ? SECURITY.RESTRICTED : SECURITY.VERIFIED, profiles, standard, testedVersions: tested };
    }
    if (profiles.length) return { status: SECURITY.UNVERIFIED, reason: 'version_not_tested', profiles, standard, testedVersions: tested };
    if (avail.status === 'security_blocked' && !avail.riskAccepted) return { status: SECURITY.BLOCKED, reason: avail.findingId || 'security_blocked', profiles: [], standard };
    return { status: SECURITY.UNVERIFIED, reason: avail.riskAccepted ? 'risk_accepted' : 'not_verified', profiles: [], standard };
  }

  /**
   * The four-dimension state of a provider. Lightweight by default (version + status command); quota only with
   * `includeUsage`. Never starts a login, never opens a browser, never runs inference.
   */
  async getProviderHealth(providerId, { refresh = false, includeUsage = false } = {}) {
    const a = this.require(providerId);
    const installation = await this.detectProvider(providerId, { refresh });
    const authentication = a.policyBlocked
      ? { providerId, status: AUTHENTICATION.UNKNOWN, required: true, scope: a.scope, account: null, method: null, detail: 'policy_blocked' }
      : await this.getAuthStatus(providerId, { refresh });
    const security = await this.securityView(providerId, installation);
    let usage = null;
    if (includeUsage && installation.status !== INSTALLATION.NOT_INSTALLED && authentication.status === AUTHENTICATION.AUTHENTICATED) {
      try { usage = await this.getUsageStatus(providerId); } catch (err) { usage = { supported: true, availability: AVAILABILITY.UNKNOWN, error: errorInfo(err) }; }
    } else if (this.entry(providerId).usage) usage = { providerId, ...this.entry(providerId).usage.value };
    const hold = this.quotaHold ? safeCall(() => this.quotaHold(providerId)) : null;
    let availability;
    if (installation.status === INSTALLATION.NOT_INSTALLED || installation.status === INSTALLATION.INCOMPATIBLE || a.policyBlocked) availability = { status: AVAILABILITY.UNAVAILABLE, reason: a.policyBlocked ? 'policy_blocked' : installation.status };
    else if (hold) availability = { status: AVAILABILITY.QUOTA_EXHAUSTED, reason: 'quota_hold', resetAt: hold.reset_at || null, source: 'host' };
    else if (usage && usage.availability && usage.availability !== AVAILABILITY.UNKNOWN) availability = { status: usage.availability, reason: 'provider_usage', resetAt: usage.availability === AVAILABILITY.QUOTA_EXHAUSTED ? (usage.groups || []).map((g) => g.resetAt).filter(Boolean).sort()[0] || null : null, source: 'provider' };
    else if (authentication.status === AUTHENTICATION.AUTHENTICATED || (authentication.required === false && installation.status === INSTALLATION.INSTALLED)) availability = { status: AVAILABILITY.UNKNOWN, reason: 'not_checked' };
    else availability = { status: AVAILABILITY.UNAVAILABLE, reason: 'auth_required' };
    return {
      providerId,
      displayName: a.displayName || providerId,
      simulated: a.simulated === true,
      installation,
      authentication,
      availability,
      security,
      usage,
      capabilities: a.capabilities || {},
      executionModes: executionModes(providerId, a),
      checkedAt: new Date().toISOString(),
    };
  }

  /** Health of several providers with bounded concurrency; one slow provider does not block the others' results. */
  async getProviderStates({ providerIds = this.listProviderIds(), concurrency = 2, refresh = false, onResult = null } = {}) {
    const out = new Array(providerIds.length);
    let next = 0;
    const worker = async () => {
      while (next < providerIds.length) {
        const i = next++;
        try { out[i] = await this.getProviderHealth(providerIds[i], { refresh }); } catch (err) { out[i] = { providerId: providerIds[i], error: errorInfo(err) }; }
        if (typeof onResult === 'function') { try { onResult(out[i]); } catch { /* host callback */ } }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, providerIds.length)) }, worker));
    return out;
  }

  /** Static compatibility matrix (no process is started). */
  getCompatibilityMatrix() {
    return this.listProviderIds().map((id) => {
      const a = this.adapters.get(id);
      return {
        providerId: id, displayName: a.displayName || id, scope: a.scope || AUTH_SCOPE.GLOBAL, authRequired: a.authRequired !== false,
        policyBlocked: a.policyBlocked === true, simulated: a.simulated === true, testedVersions: a.testedVersions || [], minVersion: a.minVersion || null,
        capabilities: a.capabilities || {}, executionModes: executionModes(id, a), notes: a.notes || [],
      };
    });
  }

  describeExecutionModes(providerId) {
    return executionModes(providerId, this.adapters.get(providerId));
  }

  /** Processes started by this library that are still running (should be empty when idle). */
  ownedProcesses() { return ownedProcesses(); }

  async shutdown() {
    for (const h of this.logins.values()) h.abort();
    const pending = [...this.logins.values()].map((h) => h.result.catch(() => {}));
    await Promise.all(pending);
    this.removeAllListeners();
  }
}

function safeCall(fn) {
  try { return fn(); } catch { return null; }
}

function defaultConnectAcp(clientInfo) {
  return (runtime, { timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS } = {}) => {
    const { AcpProxyConnection } = require('../acp/acp-proxy');
    return new AcpProxyConnection({
      runtime,
      clientInfo: clientInfo || { name: 'native-agent-core', title: 'Native Agent Core', version: '0.2.0' },
      policy: { allowedTools: [], autoAllowTools: false },
      initTimeoutMs: Math.max(30000, timeoutMs),
    });
  };
}

function createProviderAuth(options) {
  return new ProviderAuthManager(options);
}

module.exports = { ProviderAuthManager, createProviderAuth, DEFAULT_LOGIN_TIMEOUT_MS };
