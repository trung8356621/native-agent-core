'use strict';

const { EventEmitter } = require('node:events');
const { fork, spawn } = require('node:child_process');
const path = require('node:path');
const { ProviderError } = require('./acp-client');
const { serializePolicy } = require('../permission/policy');

const HOST = path.join(__dirname, 'acp-proxy-host.js');

/**
 * Parent-side ACP lifecycle boundary. The Electron main process owns only IPC requests and deadlines;
 * the proxy child owns the ACP SDK, provider process, sessions and pending permission requests.
 */
class AcpProxyConnection extends EventEmitter {
  /**
   * `promptTimeoutMs = 0` (default): no deadline on a reasoning turn. The native provider owns the reasoning
   * lifecycle; the user cancels, and a crashed or exited provider rejects the turn. Other requests keep the
   * transport timeout (`requestTimeoutMs`), and MCP calls keep their own network timeout in the product client.
   */
  constructor({ runtime, clientInfo, policy, trace = null, initTimeoutMs = 30000, requestTimeoutMs = 30000, promptTimeoutMs = 0, permissionPlugin = null }) {
    super();
    this.runtimeSpec = runtime;
    this.clientInfo = clientInfo;
    this.policy = typeof policy === 'function' ? policy : () => (policy || {});
    this.permissionPlugin = permissionPlugin;
    this.trace = typeof trace === 'function' ? trace : () => {};
    this.initTimeoutMs = initTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.promptTimeoutMs = promptTimeoutMs;
    this.child = null;
    this.info = null;
    this.ready = false;
    this.starting = null;
    this.sequence = 0;
    this.pending = new Map();
    this.promptBySession = new Map();
    this.exitEmitted = false;
  }

  get running() { return this.ready && !!this.child && this.child.connected; }

  start() {
    if (this.running) return Promise.resolve(this.info);
    if (!this.starting) this.starting = this.startOnce().finally(() => { this.starting = null; });
    return this.starting;
  }

  async startOnce() {
    this.spawnHost();
    const info = await this.request('start', [], this.initTimeoutMs);
    this.info = info;
    this.ready = true;
    return info;
  }

  spawnHost() {
    if (this.child) this.terminate(new ProviderError('offline', 'Replacing ACP proxy process.'));
    this.exitEmitted = false;
    const child = fork(HOST, [], {
      execPath: process.execPath,
      env: { ...(this.runtimeSpec.env || {}), ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    this.child = child;
    child.stderr && child.stderr.on('data', (chunk) => this.trace({ event: 'proxy_stderr', message: chunk.toString('utf8').slice(-1000) }));
    child.on('message', (message) => this.onMessage(message));
    child.on('error', (error) => this.failAll(new ProviderError('offline', error.message), true));
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.ready = false;
      this.info = null;
      this.failAll(new ProviderError('offline', `ACP proxy exited (${code ?? signal}).`), true);
    });
    child.send({
      type: 'configure',
      runtime: this.runtimeSpec,
      clientInfo: this.clientInfo,
      policy: this.currentPolicy(),
      permissionPlugin: this.permissionPlugin || null,
    });
  }

  currentPolicy() {
    try { return serializePolicy(this.policy()); } catch { return serializePolicy({}); }
  }

  newSession(options) { return this.request('newSession', [options]); }
  openSession(options) { return this.request('openSession', [options]); }
  setConfigOption(sessionId, configId, value) { return this.request('setConfigOption', [sessionId, configId, value]); }
  sessionConfigOptions(sessionId) { return this.request('sessionConfigOptions', [sessionId]); }
  authenticate(methodId) { return this.request('authenticate', [methodId], Math.max(this.initTimeoutMs, 120000)); }

  prompt(sessionId, text, options = undefined) {
    const promise = this.request('prompt', options ? [sessionId, text, options] : [sessionId, text], this.promptTimeoutMs, sessionId);
    return promise;
  }

  prepareSessionContext(sessionId, prepared) {
    return this.notify('prepareSessionContext', [sessionId, prepared]);
  }

  resolvePermission(requestKey, allow) {
    if (!this.running) return false;
    this.request('resolvePermission', [requestKey, allow], 5000).catch(() => {});
    return true;
  }

  cancel(sessionId) {
    const requestId = this.promptBySession.get(sessionId);
    if (!requestId) return false;
    this.rejectOne(requestId, new ProviderError('cancelled', 'Turn cancelled.'));
    // A responsive proxy can cancel without restart. A wedged SDK is killed after this bounded request.
    this.request('cancel', [sessionId], 1000).catch(() => {});
    return true;
  }

  stop() {
    if (!this.child) return;
    this.notify('stop', []);
    this.terminate(new ProviderError('cancelled', 'ACP proxy stopped.'));
  }

  request(method, args, timeoutMs = this.requestTimeoutMs, sessionId = null) {
    if (!this.child || !this.child.connected) return Promise.reject(new ProviderError('offline', 'ACP proxy is not running.'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        const error = new ProviderError('timeout', `${method} timed out after ${timeoutMs} ms`);
        this.rejectOne(id, error);
        this.terminate(error);
      }, timeoutMs) : null;
      this.pending.set(id, { id, method, sessionId, resolve, reject, timer });
      if (sessionId) this.promptBySession.set(sessionId, id);
      try {
        this.child.send({ type: 'request', id, method, args, policy: this.currentPolicy() });
      } catch (error) {
        this.rejectOne(id, new ProviderError('offline', error.message));
      }
    });
  }

  notify(method, args) {
    if (!this.child || !this.child.connected) return false;
    try {
      this.child.send({ type: 'notify', method, args, policy: this.currentPolicy() });
      return true;
    } catch {
      return false;
    }
  }

  onMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'response') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.finishPending(pending);
      if (message.ok) pending.resolve(message.value);
      else pending.reject(deserializeError(message.error));
      return;
    }
    if (message.type === 'session-event') {
      this.emit('session-event', message.sessionId, message.event);
      return;
    }
    if (message.type === 'trace') this.trace(message.entry);
    if (message.type === 'provider-exit') {
      this.emit('provider-exit', message.detail);
      this.terminate(new ProviderError('offline', 'Native provider exited.'));
    }
  }

  finishPending(pending) {
    clearTimeout(pending.timer);
    this.pending.delete(pending.id);
    if (pending.sessionId && this.promptBySession.get(pending.sessionId) === pending.id) this.promptBySession.delete(pending.sessionId);
  }

  rejectOne(id, error) {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.finishPending(pending);
    pending.reject(error);
  }

  failAll(error, emitExit = false) {
    for (const pending of [...this.pending.values()]) {
      this.finishPending(pending);
      pending.reject(error);
    }
    this.ready = false;
    this.info = null;
    if (emitExit && !this.exitEmitted) {
      this.exitEmitted = true;
      this.emit('exit', { error });
    }
  }

  terminate(error) {
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.failAll(error, true);
    killTree(child.pid);
  }
}

function deserializeError(value) {
  const error = new ProviderError(value && value.kind || 'provider_error', value && value.message || 'ACP proxy request failed.');
  if (value && value.code !== undefined) error.code = value.code;
  return error;
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.unref();
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch { /* already exited */ }
}

module.exports = { AcpProxyConnection, deserializeError, killTree };
