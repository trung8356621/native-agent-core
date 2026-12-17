'use strict';

const { Readable, Writable } = require('node:stream');

/**
 * ACP transport on the official `@agentclientprotocol/sdk` (pinned in package.json), replacing the former
 * hand-written NDJSON JSON-RPC peer. The SDK is ESM-only, so it is loaded with import() from the CommonJS main
 * process. Only the stable ACP v1 entrypoint is used.
 *
 * The adapter keeps the small peer surface AcpConnection relies on (request / notify / handlers / close) so the
 * Desktop's session logic, permission policy and UI events stay unchanged.
 */
let sdkPromise = null;
function loadSdk() {
  if (!sdkPromise) sdkPromise = import('@agentclientprotocol/sdk');
  return sdkPromise;
}

class SdkPeer {
  /**
   * @param {object} sdk  the loaded SDK module
   * @param {import('node:stream').Readable} input   agent stdout
   * @param {import('node:stream').Writable} output  agent stdin
   * @param {{requests: Record<string, Function>, notifications: Record<string, Function>, name: string}} handlers
   */
  constructor(sdk, input, output, { requests = {}, notifications = {}, name = 'native-agent-core' } = {}) {
    this.sdk = sdk;
    this.closed = false;
    const app = sdk.client({ name });
    for (const [method, fn] of Object.entries(requests)) app.onRequest(method, (ctx) => fn(ctx.params));
    for (const [method, fn] of Object.entries(notifications)) app.onNotification(method, (ctx) => fn(ctx.params));
    const stream = sdk.ndJsonStream(Writable.toWeb(output), Readable.toWeb(input));
    this.connection = app.connect(stream);
    this.connection.closed.then(() => { this.closed = true; }, () => { this.closed = true; });
  }

  /** Sends a request; `timeoutMs` stops waiting locally (no retry). Errors keep the JSON-RPC code/data. */
  request(method, params, { timeoutMs = 0 } = {}) {
    if (this.closed) return Promise.reject(new Error('ACP connection closed'));
    const pending = this.connection.agent.request(method, params);
    if (!timeoutMs) return pending;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`${method} timed out after ${timeoutMs} ms`);
        err.code = -32001;
        err.data = { timeout: true };
        reject(err);
      }, timeoutMs);
    });
    return Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
  }

  notify(method, params) {
    if (this.closed) return;
    this.connection.agent.notify(method, params).catch(() => {});
  }

  close(error) {
    if (this.closed) return;
    this.closed = true;
    this.connection.close(error);
  }
}

/** JSON-RPC error raised by the SDK or the local timeout (duck-typed: numeric `code`). */
function isRpcError(err) {
  return !!err && typeof err.code === 'number';
}

module.exports = { loadSdk, SdkPeer, isRpcError };
