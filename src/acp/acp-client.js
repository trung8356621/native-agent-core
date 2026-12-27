'use strict';

const { EventEmitter } = require('node:events');
const { loadSdk, SdkPeer, isRpcError } = require('./sdk-peer');
const { decidePermission: defaultDecidePermission } = require('../permission/policy');
const { ToolCallMemory, describeApproval, describeChanges, mergeToolCall } = require('../session/approval');

const ACP_PROTOCOL_VERSION = 1;

/**
 * ACP client for one native agent process (e.g. `agy acp`). Several sessions may share the process.
 * Emits 'session-event' (sessionId, event) with normalized events and 'exit' when the process stops.
 */
class AcpConnection extends EventEmitter {
  /**
   * @param {object} opts
   * @param {() => import('node:child_process').ChildProcess} opts.spawn  starts the native process
   * @param {{name: string, version: string}} opts.clientInfo
   * @param {() => object} opts.policy
   * @param {number} [opts.initTimeoutMs]
   * @param {number} [opts.promptTimeoutMs]
   */
  constructor({ spawn, clientInfo, policy, initTimeoutMs = 30000, promptTimeoutMs = 0, trace = null, decidePermission = null, permissionGuard = null, permissionTimeoutMs = 0 }) {
    super();
    this.trace = typeof trace === 'function' ? trace : () => {};
    this.spawnFn = spawn;
    this.clientInfo = clientInfo;
    this.policy = typeof policy === 'function' ? policy : () => (policy || {});
    this.decidePermission = typeof decidePermission === 'function' ? decidePermission : defaultDecidePermission;
    this.permissionGuard = typeof permissionGuard === 'function' ? permissionGuard : null;
    this.permissionTimeoutMs = Number(permissionTimeoutMs) > 0 ? Number(permissionTimeoutMs) : 0;
    this.initTimeoutMs = initTimeoutMs;
    this.promptTimeoutMs = promptTimeoutMs;
    this.child = null;
    this.peer = null;
    this.info = null;
    this.sessions = new Map();
    this.pendingPermissions = new Map();
    this.permissionSeq = 0;
    this.stderrTail = '';
    this.starting = null;
  }

  get running() { return this.peer !== null && !this.peer.closed; }

  start() {
    if (this.running) return Promise.resolve(this.info);
    if (!this.starting) {
      this.starting = this.startOnce().finally(() => { this.starting = null; });
    }
    return this.starting;
  }

  async startOnce() {
    // Load the ESM SDK before spawning so no process event can be missed while the module loads.
    const sdk = await loadSdk();
    const child = this.spawnFn();
    this.child = child;
    child.stderr && child.stderr.on('data', (d) => {
      this.stderrTail = (this.stderrTail + d.toString('utf8')).slice(-4000);
    });
    const peer = new SdkPeer(sdk, child.stdout, child.stdin, {
      name: this.clientInfo && this.clientInfo.name,
      notifications: { 'session/update': (params) => this.onSessionUpdate(params) },
      requests: { 'session/request_permission': (params) => this.onPermissionRequest(params) },
    });
    this.peer = peer;
    child.on('exit', (code, signal) => {
      peer.close(new Error(`agent exited (${code ?? signal})`));
      this.failAllPermissions();
      for (const [sessionId, s] of this.sessions) {
        if (s.running) this.emitSession(sessionId, { type: 'run.failed', error: { kind: 'offline', message: 'Native runtime stopped.' } });
        s.running = false;
      }
      this.peer = null;
      this.emit('exit', { code, signal });
    });
    child.on('error', (err) => {
      peer.close(err);
      this.emit('spawn-error', err);
    });

    const result = await peer.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false }, terminal: false,
        auth: { terminal: true },
        _meta: { 'terminal-auth': true },
      },
      clientInfo: this.clientInfo,
    }, { timeoutMs: this.initTimeoutMs });
    if (!result || result.protocolVersion !== ACP_PROTOCOL_VERSION) {
      this.stop();
      throw new ProviderError('unsupported', `Agent speaks ACP protocol ${result && result.protocolVersion}, client needs ${ACP_PROTOCOL_VERSION}.`);
    }
    const caps = result.agentCapabilities || {};
    this.trace({ event: 'initialize', agentInfo: result.agentInfo || null, agentCapabilities: caps, authMethods: (result.authMethods || []).map((m) => m.id) });
    this.info = {
      agentInfo: result.agentInfo || null,
      protocolVersion: result.protocolVersion,
      loadSession: caps.loadSession === true,
      resume: !!(caps.sessionCapabilities && caps.sessionCapabilities.resume),
      close: !!(caps.sessionCapabilities && caps.sessionCapabilities.close),
      mcpHttp: !!(caps.mcpCapabilities && caps.mcpCapabilities.http),
      embeddedContext: !!(caps.promptCapabilities && caps.promptCapabilities.embeddedContext),
      authMethods: Array.isArray(result.authMethods) ? result.authMethods.map((m) => ({
        id: m.id, name: m.name, type: m.type || 'agent', description: m.description || null,
        args: Array.isArray(m.args) ? m.args.map(String) : [],
      })) : [],
    };
    return this.info;
  }

  /** @returns {Promise<{sessionId: string, configOptions: Array, modes: object|null}>} */
  async newSession({ cwd, mcpServers }) {
    this.assertRunning();
    this.assertHttpMcp(mcpServers);
    try {
      const result = await this.peer.request('session/new', { cwd, mcpServers });
      const s = this.trackSession(result.sessionId, cwd);
      s.configOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
      s.modes = result.modes || null;
      return { sessionId: result.sessionId, configOptions: s.configOptions, modes: s.modes };
    } catch (err) {
      throw classify(err);
    }
  }

  /**
   * Re-opens a stored provider session (resume preferred: no history replay).
   * With `requireCwd`, a session that is already open in another folder is refused instead of being reused there.
   * @returns {Promise<{status: string, configOptions: Array, modes: object|null}>}
   */
  async openSession({ sessionId, cwd, mcpServers, requireCwd = false }) {
    this.assertRunning();
    this.assertHttpMcp(mcpServers);
    if (this.sessions.has(sessionId)) {
      const s = this.sessions.get(sessionId);
      if (requireCwd && s.cwd !== cwd) throw new ProviderError('workspace_unavailable', 'The provider session is open in another workspace.');
      return { status: 'active', configOptions: s.configOptions || [], modes: s.modes || null };
    }
    try {
      if (this.info.resume) {
        const result = await this.peer.request('session/resume', { sessionId, cwd, mcpServers }) || {};
        const s = this.trackSession(sessionId, cwd);
        s.configOptions = Array.isArray(result.configOptions) ? result.configOptions : (s.configOptions || []);
        s.modes = result.modes || s.modes || null;
        return { status: 'resumed', configOptions: s.configOptions, modes: s.modes };
      }
      if (this.info.loadSession) {
        const s = this.trackSession(sessionId, cwd);
        s.replaying = true;
        try {
          const result = await this.peer.request('session/load', { sessionId, cwd, mcpServers }) || {};
          s.configOptions = Array.isArray(result.configOptions) ? result.configOptions : (s.configOptions || []);
          s.modes = result.modes || s.modes || null;
        } finally {
          s.replaying = false;
        }
        return { status: 'loaded', configOptions: s.configOptions || [], modes: s.modes || null };
      }
    } catch (err) {
      this.sessions.delete(sessionId);
      throw classify(err);
    }
    throw new ProviderError('unsupported', 'Agent cannot resume or load sessions.');
  }

  /**
   * Sets one ACP session config option (model / thought_level / …). Value shape follows ACP v1:
   * select → `{ sessionId, configId, value }`; boolean → `{ sessionId, configId, type: 'boolean', value }`.
   */
  async setConfigOption(sessionId, configId, value) {
    this.assertRunning();
    const s = this.sessions.get(sessionId);
    if (!s) throw new ProviderError('unsupported', 'Unknown session.');
    const params = typeof value === 'boolean'
      ? { sessionId, configId, type: 'boolean', value }
      : { sessionId, configId, value: String(value) };
    try {
      const result = await this.peer.request('session/set_config_option', params);
      if (result && Array.isArray(result.configOptions)) s.configOptions = result.configOptions;
      return s.configOptions || [];
    } catch (err) {
      throw classify(err);
    }
  }

  sessionConfigOptions(sessionId) {
    const s = this.sessions.get(sessionId);
    return s && Array.isArray(s.configOptions) ? s.configOptions : [];
  }

  /**
   * ACP `authenticate` with a method advertised at initialize (e.g. Codex `chat-gpt`).
   * Never used for API-key methods — callers must pick ChatGPT / provider-owned login only.
   */
  async authenticate(methodId) {
    this.assertRunning();
    const id = String(methodId || '').trim();
    if (!id) throw new ProviderError('unsupported', 'Thiếu auth method id.');
    // Desktop never selects paid API / gateway auth — only Provider-owned ChatGPT/Google login.
    if (/api[_-]?key|gateway/i.test(id)) {
      throw new ProviderError('unsupported', 'Không dùng API Key / gateway — chỉ đăng nhập ChatGPT/Google chính thức.');
    }
    const allowed = (this.info && this.info.authMethods) || [];
    if (allowed.length && !allowed.some((m) => m.id === id)) {
      throw new ProviderError('unsupported', `Auth method không được Provider quảng bá: ${id}`);
    }
    try {
      return await this.peer.request('authenticate', { methodId: id }, { timeoutMs: Math.max(this.initTimeoutMs, 120000) });
    } catch (err) {
      throw classify(err);
    }
  }

  /** Sends one user prompt; resolves with the stop reason. Events stream through 'session-event'. */
  async prompt(sessionId, text, { resources = null, note = null } = {}) {
    this.assertRunning();
    const s = this.sessions.get(sessionId);
    if (!s) throw new ProviderError('unsupported', 'Unknown session.');
    const attached = Array.isArray(resources) && resources.length ? resources : null;
    if (attached && !(this.info && this.info.embeddedContext)) {
      throw new ProviderError('unsupported', 'Provider không hỗ trợ embedded context (promptCapabilities.embeddedContext) để nhận input không qua shell.');
    }
    // App-read task inputs go first as ACP embedded resources, then an optional transport note, then the task text.
    const blocks = attached
      ? [
        ...attached.map((r) => ({ type: 'resource', resource: { uri: String(r.uri), mimeType: r.mimeType || 'text/plain', text: String(r.text) } })),
        ...(note ? [{ type: 'text', text: String(note) }] : []),
        { type: 'text', text },
      ]
      : [{ type: 'text', text }];
    if (s.running) throw new ProviderError('busy', 'A turn is already running in this conversation.');
    s.running = true;
    s.cancelled = false;
    s.seenReadCalls.clear();
    s.toolCalls.clear();
    this.emitSession(sessionId, { type: 'run.started' });
    try {
      const result = await this.peer.request('session/prompt', { sessionId, prompt: blocks }, { timeoutMs: this.promptTimeoutMs });
      const stopReason = result && result.stopReason;
      // ACP PromptResponse.usage (optional): input/output/thought/cached tokens of this turn, when the agent reports it.
      if (result && result.usage && typeof result.usage === 'object') this.emitSession(sessionId, { type: 'usage.turn', usage: result.usage });
      if (stopReason === 'cancelled' || s.cancelled) {
        this.emitSession(sessionId, { type: 'run.cancelled' });
      } else if (stopReason === 'refusal') {
        this.emitSession(sessionId, { type: 'run.failed', error: { kind: 'refusal', message: 'The agent refused this request.' } });
      } else {
        this.emitSession(sessionId, { type: 'run.completed', stopReason });
      }
      return stopReason;
    } catch (err) {
      const e = classify(err);
      if (e.kind === 'timeout') {
        s.cancelled = true;
        this.peer.notify('session/cancel', { sessionId });
        this.sessions.delete(sessionId);
      }
      this.emitSession(sessionId, { type: 'run.failed', error: { kind: e.kind, message: e.message } });
      throw e;
    } finally {
      s.running = false;
    }
  }

  cancel(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s || !s.running || !this.running) return false;
    s.cancelled = true;
    this.peer.notify('session/cancel', { sessionId });
    for (const [key, p] of this.pendingPermissions) {
      if (p.sessionId === sessionId) {
        this.pendingPermissions.delete(key);
        if (p.timer) clearTimeout(p.timer);
        p.resolve({ outcome: { outcome: 'cancelled' } });
      }
    }
    return true;
  }

  prepareSessionContext(sessionId, prepared) {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    s.prepared = prepared || null;
    if (typeof this.mapPreparedContext === 'function') this.mapPreparedContext(s, prepared);
    return true;
  }

  /** Answers a permission the user was asked about. */
  resolvePermission(requestKey, allow) {
    const p = this.pendingPermissions.get(requestKey);
    if (!p) return false;
    this.pendingPermissions.delete(requestKey);
    if (p.timer) clearTimeout(p.timer);
    const optionId = allow ? p.allowOptionId : p.rejectOptionId;
    p.resolve(optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } });
    this.emitSession(p.sessionId, { type: allow && optionId ? 'tool.allowed' : 'tool.blocked', toolCallId: p.toolCallId || null, tool: p.tool, title: p.title, by: 'user', ...(allow && optionId ? {} : { reason: 'user', reasonText: BLOCK_REASONS.user }) });
    return true;
  }

  stop() {
    this.failAllPermissions();
    if (this.child && this.child.exitCode === null) {
      try { this.child.stdin.end(); } catch { /* ignore */ }
      const child = this.child;
      setTimeout(() => { if (child.exitCode === null) child.kill(); }, 1500).unref();
    }
  }

  // --- internals -------------------------------------------------------------------------------------

  trackSession(sessionId, cwd = null) {
    const s = {
      cwd, toolCalls: new ToolCallMemory(),
      running: false, cancelled: false, replaying: false,
      seenReadCalls: new Set(), preparedResources: new Set(),
      configOptions: [], modes: null,
    };
    this.sessions.set(sessionId, s);
    return s;
  }

  assertRunning() {
    if (!this.running || !this.info) throw new ProviderError('offline', 'Native runtime is not running.');
  }

  assertHttpMcp(mcpServers) {
    if (mcpServers.some((m) => m.type === 'http') && !this.info.mcpHttp) {
      throw new ProviderError('unsupported', 'Agent does not advertise HTTP MCP support (mcpCapabilities.http).');
    }
  }

  emitSession(sessionId, event) { this.emit('session-event', sessionId, event); }

  onSessionUpdate(params) {
    const sessionId = params.sessionId;
    const s = this.sessions.get(sessionId);
    if (!s || s.replaying) return;
    const u = params.update || {};
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content && u.content.type === 'text') this.emitSession(sessionId, { type: 'message.delta', text: u.content.text, ...(typeof u.messageId === 'string' ? { messageId: u.messageId } : {}) });
        break;
      case 'agent_thought_chunk':
        this.emitSession(sessionId, { type: 'thinking' }); // reasoning text is never forwarded to the UI
        break;
      case 'tool_call':
        s.toolCalls.record(u);
        this.trace({ event: 'tool_call', title: u.title, kind: u.kind, status: u.status });
        this.emitSession(sessionId, { type: 'tool.started', toolCallId: u.toolCallId, name: typeof u.name === 'string' ? u.name : null, title: u.title, kind: u.kind || 'other', status: u.status || 'pending', request: requestSummary(u) });
        break;
      case 'tool_call_update': {
        const known = mergeToolCall(s.toolCalls.get(u.toolCallId), u);
        s.toolCalls.record(u);
        if (u.status) this.trace({ event: 'tool_call_update', toolCallId: u.toolCallId || null, status: u.status });
        if (u.status === 'completed' || u.status === 'failed') {
          const done = { type: 'tool.completed', toolCallId: u.toolCallId, name: typeof u.name === 'string' ? u.name : null, status: u.status, title: u.title || null };
          if (u.status === 'failed') done.failure = failureText(u);
          else Object.assign(done, describeChanges(known));
          this.emitSession(sessionId, done);
        } else if (u.status) {
          this.emitSession(sessionId, { type: 'tool.updated', toolCallId: u.toolCallId, name: typeof u.name === 'string' ? u.name : null, status: u.status, title: u.title || null });
        }
        break;
      }
      case 'plan':
        this.emitSession(sessionId, { type: 'plan', entries: (u.entries || []).map((e) => ({ content: e.content, status: e.status })) });
        break;
      case 'usage_update':
        this.emitSession(sessionId, { type: 'usage.updated', used: u.used, size: u.size, cost: u.cost || null });
        break;
      case 'config_option_update':
        if (Array.isArray(u.configOptions)) {
          s.configOptions = u.configOptions;
          this.emitSession(sessionId, { type: 'config.updated', configOptions: u.configOptions });
        }
        break;
      default:
        break;
    }
  }

  onPermissionRequest(params) {
    const toolCall = params.toolCall || {};
    const title = typeof toolCall.title === 'string' ? toolCall.title : (toolCall.toolCallId || 'tool');
    const policyState = this.policy() || {};
    const toolCallId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : null;
    // Secured profiles never go through a consumer plugin: the mode decides (reject_all / delegate).
    const secured = policyState.mode === 'reject_all' || policyState.mode === 'delegate';
    const decide = secured ? defaultDecidePermission : this.decidePermission;
    const { decision, tool, optionId } = decide(params, policyState);
    this.trace({ event: 'permission', decision, tool, toolCall: { title: toolCall.title, kind: toolCall.kind, name: toolCall.name, rawInputKeys: toolCall.rawInput && typeof toolCall.rawInput === 'object' ? Object.keys(toolCall.rawInput) : null }, optionKinds: (params.options || []).map((o) => o.kind) });
    const reject = { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
    const session = this.sessions.get(params.sessionId);
    const guard = this.permissionGuard && !secured ? this.permissionGuard(tool, toolCall, session, policyState) : null;
    if (decision === 'allow' && guard) {
      this.emitSession(params.sessionId, { type: 'tool.blocked', toolCallId, tool, title, name: toolCall.name || null, kind: toolCall.kind || null, by: guard.by || 'policy', reason: guard.reason || null });
      return reject;
    }
    if (decision === 'reject') {
      this.emitSession(params.sessionId, { type: 'tool.blocked', toolCallId, tool: null, title, name: toolCall.name || null, kind: toolCall.kind || null, by: 'policy', ...(secured ? { request: sanitizeRequest(params) } : {}) });
      return reject;
    }
    if (decision === 'allow') {
      if (session) session.seenReadCalls.add(readFingerprint(tool, toolCall));
      this.emitSession(params.sessionId, { type: 'tool.allowed', toolCallId, tool, title, by: 'policy' });
      return { outcome: { outcome: 'selected', optionId } };
    }
    const options = Array.isArray(params.options) ? params.options : [];
    const allowOptionId = (options.find((o) => o.kind === 'allow_once') || {}).optionId || null;
    // Never reject_always: a persistent provider-side decision is never selected.
    const rejectOptionId = (options.find((o) => o.kind === 'reject_once') || {}).optionId || null;
    const requestKey = `perm-${++this.permissionSeq}`;
    const timeoutMs = this.permissionTimeoutMs || Number(policyState.permissionTimeoutMs) || 0;
    return new Promise((resolve) => {
      const pending = { resolve, sessionId: params.sessionId, toolCallId, tool, title, allowOptionId, rejectOptionId, timer: null };
      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (!this.pendingPermissions.has(requestKey)) return;
          this.pendingPermissions.delete(requestKey);
          resolve(rejectOptionId ? { outcome: { outcome: 'selected', optionId: rejectOptionId } } : { outcome: { outcome: 'cancelled' } });
          this.emitSession(params.sessionId, { type: 'tool.blocked', toolCallId, tool, title, by: 'timeout', reason: 'permission_timeout' });
        }, timeoutMs);
        if (pending.timer.unref) pending.timer.unref();
      }
      this.pendingPermissions.set(requestKey, pending);
      this.emitSession(params.sessionId, {
        type: 'approval.required', requestKey, toolCallId, tool, title,
        approval: describeApproval(params, session ? session.toolCalls.get(toolCallId) : null),
        ...(secured ? { request: sanitizeRequest(params) } : {}),
      });
    });
  }

  failAllPermissions() {
    for (const [, p] of this.pendingPermissions) {
      if (p.timer) clearTimeout(p.timer);
      p.resolve({ outcome: { outcome: 'cancelled' } });
    }
    this.pendingPermissions.clear();
  }
}

/**
 * Copy of a permission request for the host permission engine: tool identity, kind, locations and
 * arguments (strings truncated, credential-like keys dropped). Never includes provider options ids.
 */
function sanitizeRequest(params) {
  const tc = (params && params.toolCall) || {};
  const clean = (v, depth = 0) => {
    if (depth > 4) return null;
    if (typeof v === 'string') return v.slice(0, 4000);
    if (Array.isArray(v)) return v.slice(0, 50).map((x) => clean(x, depth + 1));
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v).slice(0, 40)) {
        if (/authorization|token|secret|password|api[_-]?key|cookie/i.test(k)) continue;
        out[k] = clean(x, depth + 1);
      }
      return out;
    }
    return v;
  };
  return {
    toolCall: {
      toolCallId: typeof tc.toolCallId === 'string' ? tc.toolCallId : null,
      name: typeof tc.name === 'string' ? tc.name : null,
      title: typeof tc.title === 'string' ? tc.title.slice(0, 500) : null,
      kind: typeof tc.kind === 'string' ? tc.kind : null,
      locations: Array.isArray(tc.locations) ? tc.locations.slice(0, 50).map((l) => ({ path: l && typeof l.path === 'string' ? l.path : null })) : [],
      rawInput: clean(tc.rawInput),
      content: Array.isArray(tc.content) ? tc.content.filter((c) => c && c.type === 'diff').slice(0, 20).map((c) => ({ type: 'diff', path: typeof c.path === 'string' ? c.path : null })) : [],
    },
    options: Array.isArray(params && params.options) ? params.options.map((o) => ({ kind: o && o.kind })) : [],
  };
}

function readFingerprint(tool, toolCall) {
  return `${tool || ''}:${stableJson(toolCall && toolCall.rawInput)}`;
}

function stableJson(value) {
  if (!value || typeof value !== 'object') return JSON.stringify(value || null);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

/** Arguments of an MCP tool call, whatever wrapper the runtime uses. */
function toolArgs(toolCall) {
  const raw = toolCall && toolCall.rawInput;
  if (!raw || typeof raw !== 'object') return {};
  for (const key of ['arguments', 'args', 'input', 'params']) if (raw[key] && typeof raw[key] === 'object') return raw[key];
  return raw;
}

const BLOCK_REASONS = {
  policy: 'Permission policy rejected this tool.',
  user: 'The user rejected this tool.',
  timeout: 'Permission request timed out.',
};

/** Short, display-safe summary of a tool request (arguments only; never headers or credentials). */
/** Short text of a failed tool update (the provider's own error message), for provider-specific security checks. */
function failureText(u) {
  const parts = [];
  const raw = u.rawOutput;
  if (typeof raw === 'string') parts.push(raw);
  else if (raw && typeof raw === 'object') parts.push(JSON.stringify(raw));
  for (const c of Array.isArray(u.content) ? u.content : []) {
    const t = c && c.content && c.content.text;
    if (typeof t === 'string') parts.push(t);
  }
  return parts.join(' ').slice(0, 500) || null;
}

function requestSummary(toolCall) {
  const args = toolArgs(toolCall);
  const keys = Object.keys(args);
  if (!keys.length) {
    const loc = toolCall && Array.isArray(toolCall.locations) && toolCall.locations[0] && toolCall.locations[0].path;
    return loc ? { path: String(loc).slice(0, 300) } : null;
  }
  const out = {};
  for (const key of keys.slice(0, 12)) {
    if (/authorization|token|secret|password|api[_-]?key|cookie/i.test(key)) continue;
    const v = args[key];
    out[key] = typeof v === 'string' ? v.slice(0, 200) : (v && typeof v === 'object' ? JSON.stringify(v).slice(0, 200) : v);
  }
  return out;
}

class ProviderError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

/** Maps runtime/protocol failures to the provider error kinds of the Native Agent contract. */
function classify(err) {
  if (err instanceof ProviderError) return err;
  const message = String(err && err.message || err);
  if (isRpcError(err)) {
    if (err.code === -32000) return new ProviderError('auth_required', 'Sign in to the native runtime first.');
    if (err.data && err.data.timeout) return new ProviderError('timeout', message);
    if (/quota|resource[_ ]exhausted|rate.?limit|429/i.test(message)) return new ProviderError('quota_exhausted', message);
    if (/connection closed/i.test(message)) return new ProviderError('offline', 'Native runtime stopped.');
    if (err.code === -32601) return new ProviderError('unsupported', message);
    if (/permission|forbidden|403/i.test(message)) return new ProviderError('permission_denied', message);
  }
  if (/quota|resource[_ ]exhausted|429/i.test(message)) return new ProviderError('quota_exhausted', message);
  if (/connection closed|agent exited/i.test(message)) return new ProviderError('offline', 'Native runtime stopped.');
  return new ProviderError('provider_error', message);
}

module.exports = { AcpConnection, ProviderError, classify, ACP_PROTOCOL_VERSION, readFingerprint, requestSummary, sanitizeRequest, toolArgs, BLOCK_REASONS };
