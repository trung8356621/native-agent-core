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
      secret: (id) => this.readSecret(id),
      runtimeDir: this.runtimeDir,
      clientInfo: this.clientInfo,
      permissionPlugin: this.permissionPlugin,
      appDataDir: options.appDataDir || this.appId,
      includeMock: !!options.mockAgentPath,
      mockAgentPath: options.mockAgentPath || null,
      fetchImpl: options.fetchImpl,
    });
    for (const provider of [...builtins, ...(options.providers || [])]) this.registerProvider(provider);
    if (options.provider) this.defaultProviderId = typeof options.provider === 'string' ? options.provider : options.provider.id;
    this.runtimes = new Map();
    this.sessions = new Map();
    this.closed = false;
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
    const provider = providerId ? this.providers.get(providerId) : null;
    if (!provider) return { ...base, problems: [`unknown provider: ${providerId}`] };
    if (this.mcp.list().length) return { ...base, problems: ['MCP servers are registered on this agent'] };
    const policy = this.permissionPolicy || {};
    if (policy.autoAllowTools === true || (Array.isArray(policy.allowedTools) && policy.allowedTools.length)) {
      return { ...base, problems: ['the permission policy allows tools'] };
    }
    if (typeof provider.verifyIsolation !== 'function') return { ...base, problems: [`provider ${provider.id} cannot verify tool isolation`] };
    try {
      const result = await provider.verifyIsolation({ workspace: this.workspace, mode });
      return { ...base, ...result, verified: !!(result && result.verified === true), problems: (result && result.problems) || [] };
    } catch (err) {
      return { ...base, problems: [`isolation check failed: ${defaultRedact(err && err.message ? err.message : String(err))}`] };
    }
  }

  async createSession({ providerId = this.defaultProviderId, resumeSessionId = null } = {}) {
    this.assertOpen();
    const provider = this.requireProvider(providerId);
    const availability = await provider.availability();
    if (!isUsable(availability.status) && availability.status !== STATUS.AVAILABLE) {
      throw tagged(availability.status || 'unavailable', availability.reason || `Provider ${providerId} is not usable.`);
    }
    if (provider.kind === 'planned' || availability.status === STATUS.POLICY_BLOCKED) {
      throw tagged('policy_blocked', availability.reason || 'Provider is policy blocked.');
    }
    const session = new AgentSession(this, provider, { resumeSessionId });
    this.sessions.set(session.id, session);
    this.publish(session, 'session.created', { state: session.state });
    await session.initialize();
    return session;
  }

  async shutdown() {
    this.closed = true;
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
    this.emit('event', event);
    if (session) session.emit('event', event);
    return event;
  }
}

class AgentSession extends EventEmitter {
  constructor(agent, provider, { resumeSessionId = null } = {}) {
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
  }

  async initialize() {
    this.state = 'initializing';
    fs.mkdirSync(this.agent.workspace, { recursive: true });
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
      const mapped = normalizeProviderEvent(event);
      if (event.type === 'approval.required') this.state = 'waiting_permission';
      if (event.type === 'tool.allowed' || event.type === 'tool.blocked') this.state = this.running ? 'running' : this.state;
      this.agent.publish(this, mapped.type, { sourceType: mapped.sourceType, event });
    };
    this.conn.on('session-event', this.onProviderEvent);
    this.listenersBound = true;
  }

  async run({ prompt, onEvent = null, signal = null, model = null, timeoutMs = 0 } = {}) {
    if (this.state === 'closed') throw tagged('offline', 'Session is closed.');
    if (this.running) throw tagged('busy', 'A turn is already running in this session.');
    const text = String(prompt || '');
    if (!text.trim()) throw tagged('unsupported', 'Prompt is empty.');
    if (model) {
      const options = typeof this.conn.sessionConfigOptions === 'function' ? await this.conn.sessionConfigOptions(this.providerSessionId) : this.configOptions;
      const catalog = catalogView(options || []);
      const problem = selectionError(options || [], { model });
      if (problem) throw tagged('unsupported', problem);
      const steps = planConfigApply(options || [], { model });
      for (const step of steps) await this.conn.setConfigOption(this.providerSessionId, step.configId, step.value);
      void catalog;
    }
    this.running = true;
    this.state = 'running';
    this.turnId = crypto.randomUUID();
    this.correlationId = this.turnId;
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
        ? await Promise.race([promptPromise, timeout(timeoutMs)])
        : await promptPromise;
      const output = chunks.join('');
      if (result === 'cancelled') {
        this.state = 'cancelled';
        return { status: 'cancelled', text: output, turnId: this.turnId };
      }
      this.state = 'completed';
      this.agent.publish(this, 'message.completed', { text: output });
      return { status: 'completed', text: output, turnId: this.turnId, stopReason: result };
    } catch (err) {
      if (err && err.kind === 'timeout') {
        try { this.conn.cancel(this.providerSessionId); } catch { /* already stopping */ }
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
      if (this.state === 'running' || this.state === 'waiting_permission') this.state = 'ready';
      else if (this.state !== 'closed') this.state = this.state === 'failed' || this.state === 'cancelled' || this.state === 'completed' ? 'ready' : this.state;
    }
  }

  cancel() {
    if (!this.conn || !this.providerSessionId) return false;
    return this.conn.cancel(this.providerSessionId);
  }

  resolvePermission(requestKey, allow) {
    if (!this.conn) return false;
    return this.conn.resolvePermission(requestKey, allow);
  }

  async close() {
    if (this.state === 'closed') return;
    if (this.running) this.cancel();
    if (this.conn && this.onProviderEvent) this.conn.off('session-event', this.onProviderEvent);
    this.listenersBound = false;
    this.state = 'closed';
    this.agent.storage.sessions && this.agent.storage.sessions.delete(this.id);
    this.agent.publish(this, 'session.closed', { state: 'closed' });
    this.removeAllListeners();
  }
}

function timeout(ms) {
  return new Promise((_, reject) => {
    setTimeout(() => reject(tagged('timeout', `Turn timed out after ${ms} ms`)), ms);
  });
}

function tagged(kind, message) {
  const err = new Error(message);
  err.kind = kind;
  return err;
}

module.exports = { createAgent, NativeAgent, AgentSession, SESSION_STATES };
