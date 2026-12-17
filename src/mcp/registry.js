'use strict';

const SUPPORTED_TRANSPORTS = Object.freeze(['http', 'stdio']);

function redactHeaders(headers) {
  if (!Array.isArray(headers)) return [];
  return headers.map((h) => {
    const name = String(h && h.name || '');
    const secret = /authorization|token|secret|password|api[_-]?key|cookie/i.test(name);
    return { name, value: secret ? '[redacted]' : String(h && h.value || '') };
  });
}

/**
 * Consumer-supplied MCP servers. The core validates shape and transport support.
 * It does not call tools itself and never copies headers from one server to another.
 */
class McpRegistry {
  constructor({ allowedTransports = ['http'] } = {}) {
    this.allowedTransports = new Set(allowedTransports);
    this.servers = new Map();
  }

  register(server) {
    const entry = normalizeServer(server);
    if (!SUPPORTED_TRANSPORTS.includes(entry.type)) {
      const err = new Error(`Unsupported MCP transport: ${entry.type}`);
      err.kind = 'unsupported';
      throw err;
    }
    if (!this.allowedTransports.has(entry.type)) {
      const err = new Error(`MCP transport ${entry.type} is not enabled for this runtime.`);
      err.kind = 'unsupported';
      throw err;
    }
    this.servers.set(entry.name, entry);
    return this.describe(entry.name);
  }

  unregister(name) {
    return this.servers.delete(String(name));
  }

  list() {
    return [...this.servers.values()].map((s) => this.describe(s.name));
  }

  /** ACP session entries. Header values are included for the runtime, never for logs. */
  sessionEntries() {
    return [...this.servers.values()].map((s) => {
      if (s.type === 'http') return { type: 'http', name: s.name, url: s.url, headers: s.headers };
      return { type: 'stdio', name: s.name, command: s.command, args: s.args, env: s.env };
    });
  }

  describe(name) {
    const s = this.servers.get(name);
    if (!s) return null;
    return {
      name: s.name,
      type: s.type,
      url: s.type === 'http' ? s.url : null,
      headers: s.type === 'http' ? redactHeaders(s.headers) : [],
      connected: s.connected !== false,
    };
  }

  markDisconnected(name) {
    const s = this.servers.get(String(name));
    if (s) s.connected = false;
  }
}

function normalizeServer(server) {
  if (!server || typeof server !== 'object') throw invalid('MCP server is required.');
  const name = String(server.name || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw invalid('MCP server name is invalid.');
  const type = String(server.type || '').trim();
  if (type === 'http') {
    const url = String(server.url || '').trim();
    if (!/^https?:\/\//i.test(url)) throw invalid('HTTP MCP server requires an http(s) URL.');
    const headers = Array.isArray(server.headers) ? server.headers.map((h) => ({ name: String(h.name), value: String(h.value) })) : [];
    return { type, name, url, headers, connected: true };
  }
  if (type === 'stdio') {
    const command = String(server.command || '').trim();
    if (!command) throw invalid('Stdio MCP server requires a command.');
    return {
      type, name, command,
      args: Array.isArray(server.args) ? server.args.map(String) : [],
      env: server.env && typeof server.env === 'object' ? { ...server.env } : {},
      connected: true,
    };
  }
  return { type: type || 'unknown', name, connected: false };
}

function invalid(message) {
  const err = new Error(message);
  err.kind = 'unsupported';
  return err;
}

module.exports = { McpRegistry, SUPPORTED_TRANSPORTS, redactHeaders, normalizeServer };
