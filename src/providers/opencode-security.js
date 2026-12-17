'use strict';

/**
 * OpenCode provider security (Layer A) for the secured execution profiles.
 *
 * Every secured session runs in its own job:
 * - a private HOME / USERPROFILE / APPDATA / LOCALAPPDATA / XDG_* / TEMP tree, so the user's real
 *   OpenCode config, plugins, custom tools, MCP servers, database and saved "Always allow" rules
 *   are never loaded and never written;
 * - its own OpenCode server: with private state directories `opencode acp` cannot discover the
 *   user's background service (verification commands also run with `--standalone`);
 * - an allowlisted environment (no provider keys, no OPENCODE_* overrides);
 * - a mandatory permission config in the private global config: every tool asks
 *   (`"*": "ask"`), and the tools that were observed to run without asking are denied by name.
 *
 * Before the first prompt the job is verified with OpenCode's own resolver (`--standalone debug
 * config` / `debug agents`, same env and directory). After each turn the private database is
 * checked for saved permissions, automations and jobs. Anything that cannot be verified fails closed.
 *
 * This is cooperative enforcement: OpenCode asks because its own code does so. It is not an OS
 * sandbox. Tested on OpenCode 2.5.1 only; other versions are refused for secured profiles.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { OPERATIONS, genericMapper } = require('../security/operations');

const TESTED_VERSIONS = Object.freeze(['2.5.1']);

/**
 * Tested configuration (ask-gate canary, OpenCode 2.5.1, free model big-pickle). The free model
 * gateway keeps working with it; a long per-tool deny list or `"*": "deny"` makes it refuse requests.
 */
const MANDATORY_PERMISSION = Object.freeze({
  '*': 'ask',
  execute: 'deny',
  'automation_*': 'deny',
  'opencode_*': 'deny',
  classify: 'deny',
  'generate_*': 'deny',
});
const MANDATORY_CONFIG = Object.freeze({ $schema: 'https://opencode.ai/config.json', permission: MANDATORY_PERMISSION });

/** Names that must resolve to deny for every agent (they run without asking when allowed). */
const MUST_DENY_PROBES = Object.freeze(['execute', 'automation_create', 'automation_list', 'opencode_models', 'opencode_session_rename', 'opencode_worktree_create', 'classify', 'generate_image', 'generate_video']);
/** Names that must resolve to ask or deny (never allow, never undefined). Includes an unknown probe. */
const MUST_ASK_PROBES = Object.freeze([
  'read', 'edit', 'write', 'glob', 'grep', 'list', 'shell', 'bash', 'webfetch', 'websearch', 'codesearch', 'skill',
  'subagent', 'task', 'question', 'todowrite', 'lsp', 'external_directory', 'mcp', 'nac_unknown_probe_tool',
]);
const PROBE_RESOURCES = Object.freeze(['*', 'file.txt', 'C:/outside/file.txt', '/etc/passwd', '.env', 'a.env.example', 'echo canary']);

/** Tools OpenCode 2.5.1 exposes that ask before running (observed in the canary). */
const KNOWN_TOOLS = Object.freeze([
  'read', 'write', 'edit', 'multiedit', 'patch', 'apply_patch', 'glob', 'grep', 'list', 'shell', 'bash', 'webfetch',
  'websearch', 'codesearch', 'skill', 'subagent', 'task', 'question', 'todowrite', 'todoread', 'lsp', 'browser',
  'opencode_worktree_remove', 'invalid',
]);
const DENIED_TOOL_PATTERNS = Object.freeze([/^execute$/, /^automation(_|$)/, /^opencode_/, /^classify$/, /^generate_/, /^codemode/]);

/** Config keys that can add tools, agents or servers the mandatory rules do not cover. */
const TOOL_KEYS = Object.freeze(['mcp', 'plugin', 'plugins', 'tools', 'tool', 'agent', 'agents', 'mode', 'command', 'commands']);
const PLUGIN_DIRS = Object.freeze(['plugin', 'plugins', 'tool', 'tools', 'agent', 'agents', 'command', 'commands', 'mode', 'modes']);

/** Environment variables passed to the OpenCode process. Everything else is dropped. */
const ENV_ALLOWLIST = Object.freeze([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'SYSTEMDRIVE', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER', 'OS', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
]);

/** OpenCode tool name → operation. Tools that default to the session directory are marked. */
const TOOL_OPERATIONS = Object.freeze({
  read: { operation: OPERATIONS.FILE_READ },
  write: { operation: OPERATIONS.FILE_WRITE },
  edit: { operation: OPERATIONS.FILE_EDIT },
  multiedit: { operation: OPERATIONS.FILE_EDIT },
  patch: { operation: OPERATIONS.FILE_EDIT },
  apply_patch: { operation: OPERATIONS.FILE_EDIT },
  glob: { operation: OPERATIONS.DIRECTORY_LIST, cwdDefault: true },
  list: { operation: OPERATIONS.DIRECTORY_LIST, cwdDefault: true },
  grep: { operation: OPERATIONS.SEARCH, cwdDefault: true },
  shell: { operation: OPERATIONS.SHELL },
  bash: { operation: OPERATIONS.SHELL },
  webfetch: { operation: OPERATIONS.NETWORK },
  websearch: { operation: OPERATIONS.NETWORK },
  codesearch: { operation: OPERATIONS.NETWORK },
  subagent: { operation: OPERATIONS.SUBAGENT },
  task: { operation: OPERATIONS.SUBAGENT },
});

const opencodeMapper = Object.freeze({
  id: 'opencode',
  map(toolCall) {
    const name = toolCall && typeof toolCall.name === 'string' ? toolCall.name : null;
    if (name && TOOL_OPERATIONS[name]) return { ...TOOL_OPERATIONS[name], toolName: name };
    if (name) return { operation: OPERATIONS.UNKNOWN, toolName: name };
    return genericMapper.map(toolCall);
  },
});

function isDeniedTool(name) { return DENIED_TOOL_PATTERNS.some((re) => re.test(String(name || ''))); }
function isKnownTool(name) { return KNOWN_TOOLS.includes(name) && !isDeniedTool(name); }

/** Layer A restriction: tools that must never be approved, whatever the application says. */
function restriction(request) {
  if (!request) return 'invalid request';
  if (request.toolName && isDeniedTool(request.toolName)) return `${request.toolName} runs without permission checks in OpenCode and is always denied`;
  if (request.optionKinds && request.optionKinds.length && !request.optionKinds.includes('reject_once')) return 'the provider offered no one-time rejection';
  return null;
}

// --- evaluation of OpenCode's resolved rules ---------------------------------------------------------

function globToRegex(glob) {
  const escaped = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

/** OpenCode evaluates permission rules in order; the last matching rule wins. */
function effectiveDecision(rules, action, resource) {
  let decision = null;
  for (const r of rules) {
    if (!r || typeof r !== 'object' || typeof r.action !== 'string' || typeof r.resource !== 'string') continue;
    if (globToRegex(r.action).test(action) && globToRegex(r.resource).test(resource)) decision = r.effect;
  }
  return decision;
}

/** Check `opencode debug agents` output against the mandatory gate. */
function evaluateAgents(agents) {
  const problems = [];
  if (!Array.isArray(agents) || agents.length === 0) return { verified: false, agents: 0, problems: ['no agents reported'] };
  for (const agent of agents) {
    const id = agent && agent.id;
    const rules = agent && Array.isArray(agent.permissions) ? agent.permissions : null;
    if (!rules) { problems.push(`${id}: no permission rules`); continue; }
    const named = rules.map((r) => r && r.action).filter((a) => typeof a === 'string' && !/[*?]/.test(a));
    for (const action of MUST_DENY_PROBES) {
      for (const resource of PROBE_RESOURCES) {
        const d = effectiveDecision(rules, action, resource);
        if (d !== 'deny') { problems.push(`${id}: ${action} ${resource} -> ${d || 'none'} (must be deny)`); break; }
      }
    }
    for (const action of new Set([...MUST_ASK_PROBES, ...named])) {
      if (isDeniedTool(action)) continue;
      for (const resource of PROBE_RESOURCES) {
        const d = effectiveDecision(rules, action, resource);
        if (d !== 'ask' && d !== 'deny') { problems.push(`${id}: ${action} ${resource} -> ${d || 'none'} (must ask)`); break; }
      }
    }
  }
  return { verified: problems.length === 0, agents: agents.length, problems: problems.slice(0, 20) };
}

/** Check `opencode debug config` sources: only the mandatory document may define rules; nothing may add tools. */
function evaluateConfigSources(sources, { configFile, listDir = defaultListDir } = {}) {
  const problems = [];
  if (!Array.isArray(sources)) return { loaded: false, problems: ['opencode debug config output is not a list'] };
  let loaded = false;
  const same = (a, b) => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  for (const s of sources) {
    if (!s || typeof s !== 'object') continue;
    if (s.type === 'directory' && s.path) {
      for (const sub of PLUGIN_DIRS) {
        for (const name of listDir(path.join(s.path, sub))) problems.push(`${sub} entry ${name} in a config directory`);
      }
    }
    if (s.type === 'document') {
      const ours = same(s.path, configFile);
      if (ours) loaded = true;
      const info = s.info && typeof s.info === 'object' ? s.info : {};
      for (const key of Object.keys(info)) {
        if (TOOL_KEYS.includes(key)) problems.push(`config ${ours ? 'mandatory' : 'document'} defines ${key}`);
        if (!ours && (key === 'permission' || key === 'permissions')) problems.push('another config document defines permission rules');
      }
    } else if (s.type && s.type !== 'directory') {
      problems.push(`unexpected config source type ${s.type}`);
    }
  }
  if (!loaded) problems.push('OpenCode did not load the mandatory security config');
  return { loaded, problems };
}

function defaultListDir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function parseJsonArray(stdout) {
  const text = String(stdout || '');
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end < start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

function runOpenCode({ binary, cwd, env, args, timeoutMs = 90000 }) {
  return new Promise((resolve) => {
    try {
      execFile(binary, args, { cwd, env, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        resolve(err ? { ok: false, error: err.code || err.message } : { ok: true, stdout });
      });
    } catch (err) {
      resolve({ ok: false, error: err.code || err.message });
    }
  });
}

// --- private job ---------------------------------------------------------------------------------------

function privateEnv(root, source = process.env) {
  const env = {};
  const wanted = new Set(ENV_ALLOWLIST);
  for (const [k, v] of Object.entries(source || {})) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (wanted.has(upper)) env[upper === 'PATH' && process.platform === 'win32' ? 'Path' : k] = v;
    else if (/^(http|https|no)_proxy$/.test(k)) env[k] = v;
  }
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
  });
  return env;
}

function jobsRoot(baseDir, appId) {
  return path.resolve(baseDir || path.join(os.tmpdir(), 'native-agent-core-jobs', appId || 'app'));
}

/**
 * Create a private OpenCode job directory.
 * @param {object} args
 * @param {string} args.binary opencode executable
 * @param {'skill-porting'|'restricted'} args.profile
 * @param {string} [args.workspace] consumer workspace (restricted). Porting uses a private empty one.
 * @param {string} [args.baseDir] parent of job directories (default: OS temp)
 * @param {string} [args.appId]
 * @param {object} [args.sourceEnv]
 */
function createOpenCodeJob({ binary, profile, workspace = null, baseDir = null, appId = 'app', sourceEnv = process.env, run = runOpenCode, listDir = defaultListDir, openDatabase = defaultOpenDatabase }) {
  const id = `job-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const root = path.join(jobsRoot(baseDir, appId), id);
  const home = path.join(root, 'home');
  const configDir = path.join(home, '.config', 'opencode');
  const configFile = path.join(configDir, 'opencode.json');
  const dataDir = path.join(home, '.local', 'share', 'opencode');
  for (const d of [configDir, dataDir, path.join(home, '.local', 'state'), path.join(home, '.cache'), path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'tmp')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(path.join(root, '.native-agent-core-job'), `${JSON.stringify({ id, profile, createdAt: new Date().toISOString(), pid: process.pid })}\n`);
  fs.writeFileSync(configFile, `${JSON.stringify(MANDATORY_CONFIG, null, 2)}\n`);
  let cwd;
  if (profile === 'skill-porting' || !workspace) {
    cwd = path.join(root, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });
  } else {
    cwd = path.resolve(workspace);
    if (!fs.existsSync(cwd)) fs.mkdirSync(cwd, { recursive: true });
  }
  const env = privateEnv(root, sourceEnv);
  // `opencode acp` has no --standalone flag (2.5.1). Shared-server reuse is prevented by the private
  // HOME/XDG state: the background service is discovered through those directories, so a job only
  // sees its own server. The library canary checks that the job's private database is the one used.
  const args = ['acp'];
  let cleaned = false;

  const job = {
    id, root, home, cwd, configFile, dataDir, profile, env,
    runtime: { command: binary, args, cwd, env },
    privateWorkspace: cwd.startsWith(root),

    async verify() {
      const base = { provider: 'opencode', profile, checkedAt: new Date().toISOString(), version: null, agents: 0 };
      const fail = (problems, extra = {}) => ({ ...base, ...extra, verified: false, problems: problems.slice(0, 20) });
      try {
        if (!binary) return fail(['opencode binary not found']);
        const ver = await run({ binary, cwd, env, args: ['--version'] });
        const version = ver.ok ? (String(ver.stdout).match(/\d+\.\d+\.\d+/) || [null])[0] : null;
        if (!version) return fail([`opencode version unknown${ver.ok ? '' : `: ${ver.error}`}`]);
        if (!TESTED_VERSIONS.includes(version)) return fail([`OpenCode ${version} is not a tested version for secured profiles (tested: ${TESTED_VERSIONS.join(', ')})`], { version });
        const cfg = await run({ binary, cwd, env, args: ['--standalone', 'debug', 'config'] });
        if (!cfg.ok) return fail([`opencode debug config failed: ${cfg.error}`], { version });
        const sources = parseJsonArray(cfg.stdout);
        const config = evaluateConfigSources(sources, { configFile, listDir });
        const res = await run({ binary, cwd, env, args: ['--standalone', 'debug', 'agents'] });
        if (!res.ok) return fail([...config.problems, `opencode debug agents failed: ${res.error}`], { version });
        const agents = parseJsonArray(res.stdout);
        if (!agents) return fail([...config.problems, 'opencode debug agents output is not JSON'], { version });
        const evaluation = evaluateAgents(agents);
        const state = await job.inspectState({ phase: 'before' });
        const problems = [...config.problems, ...evaluation.problems, ...(state.verified === false ? state.problems : [])];
        return { ...base, version, agents: evaluation.agents, verified: problems.length === 0, problems: problems.slice(0, 20), state: state.status };
      } catch (err) {
        return fail([`verification failed: ${err && err.message}`]);
      }
    },

    /**
     * Inspect the private OpenCode database: saved permissions, automations and jobs must be absent.
     * Returns { verified: true|false|null, status, counts, problems }. null = could not be checked.
     */
    async inspectState() {
      const file = path.join(dataDir, 'opencode.db');
      if (!fs.existsSync(file)) return { verified: true, status: 'no-database', counts: {}, problems: [] };
      const db = openDatabase(file);
      if (!db) return { verified: null, status: 'not-verified', counts: {}, problems: ['node:sqlite is not available; the provider database was not inspected'] };
      const counts = {};
      const problems = [];
      try {
        for (const table of ['permission', 'automation', 'job']) {
          const n = db.count(table);
          counts[table] = n;
          if (typeof n === 'number' && n > 0) problems.push(`provider database has ${n} ${table} row(s)`);
        }
      } finally {
        db.close();
      }
      return { verified: problems.length === 0, status: problems.length ? 'changed' : 'clean', counts, problems };
    },

    /** Remove the private job tree (call after the process has stopped). Idempotent. */
    async cleanup() {
      if (cleaned) return { removed: true, root };
      for (let i = 0; i < 10; i++) {
        try {
          fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
          cleaned = true;
          return { removed: true, root };
        } catch (err) {
          if (i === 9) return { removed: false, root, error: err.code || err.message };
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      return { removed: false, root };
    },
  };
  return job;
}

/** Minimal read-only SQLite access through node:sqlite (Node 22.5+). Returns null when unavailable. */
function defaultOpenDatabase(file) {
  let sqlite;
  try {
    const original = process.emitWarning;
    process.emitWarning = () => {};
    try { sqlite = require('node:sqlite'); } finally { process.emitWarning = original; }
  } catch { return null; }
  let handle;
  try { handle = new sqlite.DatabaseSync(file, { readOnly: true }); } catch { return null; }
  return {
    count(table) {
      try { return handle.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get().c; } catch (err) {
        return /no such table/i.test(err.message) ? 0 : `error: ${err.message.slice(0, 80)}`;
      }
    },
    close() { try { handle.close(); } catch { /* closed */ } },
  };
}

/** Remove job directories left by a crashed process (older than maxAgeMs and marked as jobs). */
function sweepStaleJobs({ baseDir = null, appId = 'app', maxAgeMs = 6 * 3600 * 1000, now = Date.now() } = {}) {
  const root = jobsRoot(baseDir, appId);
  const removed = [];
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return removed; }
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith('job-')) continue;
    const dir = path.join(root, e.name);
    const marker = path.join(dir, '.native-agent-core-job');
    try {
      const st = fs.statSync(marker);
      if (now - st.mtimeMs < maxAgeMs) continue;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      removed.push(e.name);
    } catch { /* not a job dir or still locked */ }
  }
  return removed;
}

const OPENCODE_SECURITY_LIMITATIONS = Object.freeze([
  'Enforcement relies on OpenCode sending session/request_permission for tools marked "ask"; it is not an OS sandbox.',
  'Tools that never ask (Code Mode execute, automation_*, opencode_*, classify, generate_*) are denied by name; a new OpenCode version could add others, so only tested versions are accepted.',
  'Secured jobs run without the user\'s OpenCode login (private data directory); only models that need no login (free models) are available there.',
  'Provider inference traffic leaves the machine; there is no network isolation.',
]);

/**
 * Provider security descriptor (Layer A) for OpenCode, as used by NativeAgent secured sessions and
 * SecuredConnection. Consumers with their own provider registry can attach it to their OpenCode entry.
 * @param {object} options
 * @param {() => string|null} options.resolveBinary returns the OpenCode binary path
 * @param {object} [options.sourceEnv=process.env] environment the private job env is filtered from
 */
function opencodeProviderSecurity({ resolveBinary, sourceEnv = process.env } = {}) {
  if (typeof resolveBinary !== 'function') throw new TypeError('resolveBinary is required');
  return {
    providerId: 'opencode',
    enforcement: 'cooperative-provider-permission',
    profiles: ['skill-porting', 'restricted'],
    testedVersions: TESTED_VERSIONS,
    mapper: opencodeMapper,
    isKnownTool,
    restriction,
    limitations: OPENCODE_SECURITY_LIMITATIONS,
    async prepareJob({ profile, workspace = null, baseDir = null, appId = 'app' } = {}) {
      return createOpenCodeJob({ binary: resolveBinary(), profile, workspace, baseDir, appId, sourceEnv });
    },
    sweep({ baseDir = null, appId = 'app' } = {}) { return sweepStaleJobs({ baseDir, appId }); },
    projectConfigIn,
  };
}

/** OpenCode project configuration found directly in `dir` (it would change permissions or load plugins). */
function projectConfigIn(dir) {
  const found = [];
  for (const name of ['opencode.json', 'opencode.jsonc', '.opencode']) {
    try { if (fs.existsSync(path.join(dir, name))) found.push(name); } catch { found.push(name); }
  }
  return found;
}

module.exports = {
  opencodeProviderSecurity,
  projectConfigIn,
  TESTED_VERSIONS, MANDATORY_CONFIG, MANDATORY_PERMISSION, MUST_DENY_PROBES, MUST_ASK_PROBES, PROBE_RESOURCES, KNOWN_TOOLS,
  ENV_ALLOWLIST, TOOL_OPERATIONS, OPENCODE_SECURITY_LIMITATIONS,
  opencodeMapper, isDeniedTool, isKnownTool, restriction, effectiveDecision, evaluateAgents, evaluateConfigSources,
  parseJsonArray, privateEnv, createOpenCodeJob, sweepStaleJobs, jobsRoot, runOpenCode, defaultOpenDatabase,
};
