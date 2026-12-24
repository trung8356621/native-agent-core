'use strict';

/**
 * DeepSeek Harness over its official ACP server (`dsh --profile acp`). EXPERIMENTAL, personal development only.
 *
 * Boundary, in the order it is enforced:
 * 1. A loopback gateway is the only model endpoint the Harness knows (`DEEPSEEK_BASE_URL`). It refuses any request that
 *    offers a tool to the model, so the model can never ask for files, a shell, the web, MCP or subagents, whatever the
 *    installed Harness version or its configuration does. It also holds the real API key: the Harness only gets a
 *    random token that is worthless elsewhere.
 * 2. A patch overlay turns off every tool, session-log upload, telemetry, skills and account route at the source.
 * 3. The process gets a private DSH_HOME and profile directories, an allowlisted environment and an empty workspace.
 *
 * Not covered: the Harness process itself is not in an OS sandbox. See LIMITATIONS.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { AcpProxyConnection } = require('../acp/acp-proxy');
const { ProviderError } = require('../acp/acp-client');

const UPSTREAM = 'https://api.deepseek.com/anthropic';
const DEFAULT_MODEL = 'deepseek-flash';
const MAX_OUTPUT_TOKENS = 64000;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;

const LIMITATIONS = Object.freeze([
  'The Harness process runs with the rights of the user; there is no OS sandbox.',
  'Developer preview: configuration ids can change. The gateway still refuses every request that carries a tool.',
]);

/** Everything that gives the model a tool, reads user configuration, or sends data anywhere but the model endpoint. */
const DISABLED_PLUGINS = Object.freeze([
  'tool-plugin-manager', 'plugin-manager', 'session-log-deepseek', 'typert-gateway', 'remote-access',
  'plugin-package-inventory-deepseek', 'otel', 'session-telemetry-otel', 'cli-account', 'tool-bash', 'tool-pwsh', 'tool-jobs',
  'tool-fs', 'tool-fs-search', 'agent-instructions', 'skill-filesystem', 'tool-skill', 'upstream-skills', 'command-feedback',
  'tool-agent-team', 'tool-subagent-control', 'tool-subagent', 'tool-subagent-fork', 'tool-workflow', 'tool-todo', 'tool-goal',
  'plan-mode', 'web-search-deepseek', 'web-deepseek-api', 'web-fetch-http', 'tool-web', 'mcp-resources',
  'llm-deepseek-account', 'deepseek-account', 'llm-pi-ai',
]);

/** Only these request fields reach DeepSeek (drops session logs or metadata a later version may add). */
const FORWARDED_FIELDS = Object.freeze(['model', 'messages', 'system', 'max_tokens', 'stream', 'thinking', 'output_config', 'stop_sequences', 'temperature', 'top_p']);

const ENV_ALLOWLIST = Object.freeze(['SystemRoot', 'windir', 'SystemDrive', 'COMSPEC', 'PATH', 'Path', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'LANG']);

function patchOverlay(model = DEFAULT_MODEL) {
  return `${DISABLED_PLUGINS.map((id) => `- id: ${id}\n  disabled: true\n`).join('')}- id: acp\n  config:\n    provider: deepseek-official\n    model: ${model}\n`;
}

function harnessAt(dir) {
  const exe = path.join(dir, 'DeepSeek Harness.exe');
  const cli = path.join(dir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
  return fs.existsSync(exe) && fs.existsSync(path.join(dir, 'resources', 'app.asar')) ? { exe, cli } : null;
}

/** Folder of the last successful lookup: a registry query that fails on a busy machine is not an uninstall. */
let lastFound = null;

/** Installed copy from the per-user Windows uninstall entry (any folder the user chose). Read-only registry query. */
function detectHarness({ configuredDir = '', platform = process.platform, run = execFile } = {}) {
  if (configuredDir) {
    const at = harnessAt(configuredDir);
    return Promise.resolve(at ? { available: true, ...at, version: null } : { available: false, reason: 'deepseek_harness_not_installed' });
  }
  if (platform !== 'win32') return Promise.resolve({ available: false, reason: 'deepseek_harness_not_installed' });
  const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  // `err.killed`: our own timeout ended the query. Any other answer (entry gone, folder gone) means not installed.
  const missing = (err) => {
    const at = err && err.killed && lastFound ? harnessAt(lastFound.dir) : null;
    if (at) return { available: true, ...at, version: lastFound.version };
    if (!(err && err.killed)) lastFound = null;
    return { available: false, reason: 'deepseek_harness_not_installed' };
  };
  return new Promise((resolve) => {
    run(reg, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', '/s', '/f', 'DeepSeek Harness', '/d'], { windowsHide: true, timeout: 10000 }, (err, stdout) => {
      const key = (/^(HKEY_CURRENT_USER\\.+)$/m.exec(String(stdout || '')) || [])[1];
      if (!key) { resolve(missing(err)); return; }
      run(reg, ['query', key.trim()], { windowsHide: true, timeout: 10000 }, (e, out) => {
        const value = (name) => ((new RegExp(`^\\s+${name}\\s+REG_SZ\\s+(.+)$`, 'm').exec(String(out || '')) || [])[1] || '').trim();
        const dir = value('InstallLocation');
        const at = dir ? harnessAt(dir) : null;
        if (!at) { resolve(missing(e)); return; }
        lastFound = { dir, version: value('DisplayVersion') || null };
        resolve({ available: true, ...at, version: lastFound.version });
      });
    });
  });
}

/**
 * Loopback model endpoint. `authorize({ bytes, maxTokens, model })` is the host's gate for every paid request: it returns
 * `{ apiKey, settle }` or throws `{ kind, message }`. `settle(usage)` books real tokens, `settle(null)` a request that was
 * sent without reported usage, `settle(false)` one that was refused free of charge.
 */
class DeepSeekGateway {
  constructor({ authorize, onUsage = () => {}, models = [DEFAULT_MODEL], maxOutputTokens = MAX_OUTPUT_TOKENS, upstream = UPSTREAM, fetchImpl = fetch }) {
    Object.assign(this, { authorize, onUsage, models, maxOutputTokens, upstream, fetchImpl });
    this.token = `sk-${crypto.randomBytes(24).toString('hex')}`;
    this.server = null;
    this.failure = null;
  }

  async start() {
    if (this.server) return this.url;
    const server = http.createServer((req, res) => { this.handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(502); res.end(); }); });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    this.server = server;
    this.url = `http://127.0.0.1:${server.address().port}`;
    return this.url;
  }

  stop() {
    if (!this.server) return;
    this.server.closeAllConnections();
    this.server.close();
    this.server = null;
  }

  /** The first refusal of a turn is its cause; the Harness only sees a generic HTTP error. */
  takeFailure() { const f = this.failure; this.failure = null; return f; }

  refuse(res, status, kind, message) {
    this.failure = this.failure || new ProviderError(kind, message);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }));
  }

  async handle(req, res) {
    const given = Buffer.from(String(req.headers['x-api-key'] || ''));
    const token = Buffer.from(this.token);
    if (given.length !== token.length || !crypto.timingSafeEqual(given, token)) { res.writeHead(401); res.end(); return; }
    if (req.method !== 'POST' || req.url !== '/v1/messages') { res.writeHead(404); res.end(); return; }
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_REQUEST_BYTES) { this.refuse(res, 413, 'unsupported', 'Request too large.'); return; }
      chunks.push(c);
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { this.refuse(res, 400, 'unsupported', 'Invalid request.'); return; }
    const inlineTool = (body.messages || []).some((m) => Array.isArray(m.content) && m.content.some((b) => /tool/.test(String(b && b.type))));
    if ((body.tools !== undefined && !(Array.isArray(body.tools) && body.tools.length === 0)) || inlineTool) {
      this.refuse(res, 400, 'security_violation', 'DeepSeek Harness tried to give the model a tool; the request was not sent.');
      return;
    }
    if (!this.models.includes(body.model)) { this.refuse(res, 400, 'unsupported', `Model ${String(body.model).slice(0, 60)} is not enabled.`); return; }
    const out = Object.fromEntries(FORWARDED_FIELDS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
    out.max_tokens = Math.min(Number(out.max_tokens) || this.maxOutputTokens, this.maxOutputTokens);
    out.stream = true;
    const payload = JSON.stringify(out);
    let grant;
    try { grant = await this.authorize({ bytes: Buffer.byteLength(payload), maxTokens: out.max_tokens, model: out.model }); } catch (err) {
      this.refuse(res, 400, err.kind || 'provider_error', err.message);
      return;
    }
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const usage = { input: 0, cached: 0, output: 0, reasoning: 0 };
    let reported = false;
    let accepted = true;
    let booked = false;
    const book = () => {
      if (booked || !reported) return;
      booked = true;
      grant.settle(usage);
      this.onUsage({ ...usage });
    };
    try {
      const up = await this.fetchImpl(`${this.upstream}/v1/messages`, {
        method: 'POST', redirect: 'error', signal: abort.signal, body: payload,
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', 'anthropic-version': String(req.headers['anthropic-version'] || '2023-06-01'), 'x-api-key': grant.apiKey },
      });
      if (!up.ok) {
        accepted = false;
        if (up.status === 401) this.refuse(res, 400, 'auth_required', 'DeepSeek refused the API key.');
        else if (up.status === 402) this.refuse(res, 400, 'budget_exhausted', 'The DeepSeek account has no balance.');
        else { res.writeHead(up.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `DeepSeek HTTP ${up.status}` } })); }
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of up.body) {
        res.write(chunk);
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          let e;
          try { e = JSON.parse(line.slice(5)); } catch { continue; }
          const u = (e.message && e.message.usage) || e.usage;
          if (!u) continue;
          if (u.input_tokens !== undefined) usage.input = u.input_tokens + (u.cache_creation_input_tokens || 0);
          if (u.cache_read_input_tokens !== undefined) usage.cached = u.cache_read_input_tokens;
          if (u.output_tokens !== undefined) usage.output = u.output_tokens;
          const d = u.output_tokens_details || u.completion_tokens_details;
          if (d) usage.reasoning = d.thinking_tokens || d.reasoning_tokens || 0;
          if (e.type === 'message_delta') reported = true;
        }
      }
      // Book the turn before the Harness sees its end, so the next request reads an up-to-date ledger.
      book();
      res.end();
    } finally {
      book(); // the Harness may hang up after the last event it needs, before the stream itself ends: usage is final by then
      grant.settle(accepted ? null : false); // no-op once settled
    }
  }
}

/** Resources the model already has in this session are named, not sent again; the rest goes in stable-first order. */
function renderInputs(resources, seen) {
  const rows = (resources || []).map((r) => ({
    name: decodeURIComponent(String(r.uri).split('/').pop()), text: String(r.text),
  })).map((r) => ({ ...r, id: `${r.name}:${crypto.createHash('sha256').update(r.text).digest('hex')}` }));
  const known = rows.filter((r) => seen.has(r.id));
  const fresh = rows.filter((r) => !seen.has(r.id));
  return {
    ids: rows.map((r) => r.id),
    text: [
      ...known.map((r) => `<input_file name="${r.name}" unchanged="true">Identical to the latest ${r.name} given earlier in this conversation.</input_file>`),
      ...fresh.map((r) => `<input_file name="${r.name}">\n${r.text}\n</input_file>`),
    ].join('\n\n'),
  };
}

const NEXT_TASK_NOTE = 'New, separate task. Use the input files named here; an input file given now replaces an earlier one with the same name. Do not repeat or change answers of earlier tasks.';

/**
 * One Harness process. Tasks of the same workspace share one ACP session (`reuseTurns` turns at most), so the context the
 * Harness keeps is reused instead of sent again. Host MCP servers are never passed on.
 */
class DeepSeekHarnessConnection extends AcpProxyConnection {
  constructor({ detected, runtimeDir, authorize, reuseTurns = 1, gateway = null, env = process.env, ...rest }) {
    const root = path.join(runtimeDir, 'deepseek-harness');
    super({ ...rest, runtime: { command: detected.exe, args: ['--expose-internals', detected.cli, '--profile', 'acp', '--patch', path.join(root, 'nac-lock.yml')], cwd: path.join(root, 'cwd'), env: {} } });
    this.root = root;
    this.sourceEnv = env;
    this.reuseTurns = reuseTurns;
    this.shared = new Map(); // workspace -> { sessionId, configOptions, turns, seen, busy }
    this.active = new Set();
    this.gateway = gateway || new DeepSeekGateway({ authorize });
    this.gateway.onUsage = (u) => {
      this.trace({ event: 'deepseek_usage', ...u });
      if (this.active.size !== 1) return;
      const [sessionId] = this.active;
      this.emit('session-event', sessionId, { type: 'usage.turn', usage: { inputTokens: u.input, cachedReadTokens: u.cached, outputTokens: u.output, thoughtTokens: u.reasoning } });
    };
    this.on('exit', () => { this.shared.clear(); this.active.clear(); });
  }

  async startOnce() {
    const dirs = Object.fromEntries(['home', 'user', 'appdata', 'localappdata', 'cwd'].map((d) => [d, path.join(this.root, d)]));
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(this.root, 'nac-lock.yml'), patchOverlay());
    const env = {};
    for (const k of ENV_ALLOWLIST) if (this.sourceEnv[k] !== undefined) env[k] = this.sourceEnv[k];
    this.runtimeSpec.env = {
      ...env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: dirs.home, HOME: dirs.user, USERPROFILE: dirs.user, APPDATA: dirs.appdata, LOCALAPPDATA: dirs.localappdata,
      DEEPSEEK_API_KEY: this.gateway.token, DEEPSEEK_BASE_URL: await this.gateway.start(),
    };
    return super.startOnce();
  }

  workspaceOf(cwd) {
    const dir = path.join(this.root, 'workspaces', crypto.createHash('sha256').update(String(cwd)).digest('hex').slice(0, 16));
    fs.mkdirSync(dir, { recursive: true });
    return dir; // stays empty: the task's own workspace is never shown to the Harness
  }

  async newSession({ cwd }) {
    const open = this.shared.get(cwd);
    if (open && !open.busy && open.turns < this.reuseTurns) return { sessionId: open.sessionId, configOptions: open.configOptions, modes: null, reused: true };
    const created = await super.newSession({ cwd: this.workspaceOf(cwd), mcpServers: [] });
    this.shared.set(cwd, { sessionId: created.sessionId, configOptions: created.configOptions, turns: 0, seen: new Set(), busy: false });
    return created;
  }

  openSession({ sessionId, cwd }) { return super.openSession({ sessionId, cwd: this.workspaceOf(cwd), mcpServers: [] }); }

  async setConfigOption(sessionId, configId, value) {
    const options = await super.setConfigOption(sessionId, configId, value);
    for (const s of this.shared.values()) if (s.sessionId === sessionId) s.configOptions = options;
    return options;
  }

  async prompt(sessionId, text, { resources = null, note = null } = {}) {
    const entry = [...this.shared.entries()].find(([, s]) => s.sessionId === sessionId);
    const s = entry ? entry[1] : { turns: 0, seen: new Set() };
    if (s.busy) throw new ProviderError('busy', 'A turn is already running in this conversation.');
    const inputs = renderInputs(resources, s.seen);
    const full = [s.turns ? NEXT_TASK_NOTE : '', inputs.text, inputs.text ? note || '' : '', text].filter(Boolean).join('\n\n');
    s.busy = true;
    this.active.add(sessionId);
    this.gateway.takeFailure();
    let ok = false;
    try {
      const stop = await super.prompt(sessionId, full);
      const failure = this.gateway.takeFailure();
      if (failure) throw failure;
      ok = stop === 'end_turn';
      return stop;
    } catch (err) {
      throw this.gateway.takeFailure() || err;
    } finally {
      s.busy = false;
      this.active.delete(sessionId);
      s.turns += 1;
      for (const id of inputs.ids) {
        const name = id.slice(0, id.lastIndexOf(':'));
        for (const old of [...s.seen]) if (old.startsWith(`${name}:`)) s.seen.delete(old);
        s.seen.add(id);
      }
      if (!ok && entry) this.shared.delete(entry[0]); // an unfinished turn never becomes context for the next one
    }
  }

  stop() { super.stop(); this.gateway.stop(); }
}

module.exports = {
  DeepSeekHarnessConnection, DeepSeekGateway, detectHarness, patchOverlay, renderInputs,
  DISABLED_PLUGINS, LIMITATIONS, MAX_OUTPUT_TOKENS,
};
