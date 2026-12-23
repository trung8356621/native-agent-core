'use strict';

/**
 * Google Antigravity CLI (`agy`) provider security (Layer A) for the secured execution profiles.
 *
 * Every secured session runs in its own job:
 * - a private `--gemini-dir` with an app-owned CLI settings file, an empty MCP config, built-in
 *   plugins switched off and a PreToolUse/PostToolUse hook pair; the user's personal Antigravity
 *   folder (rules, MCP servers, plugins, saved permission grants) is never loaded or written;
 * - a private HOME / USERPROFILE / APPDATA / LOCALAPPDATA / TEMP and an allowlisted environment.
 *   agy finds the user's existing sign-in itself through the operating system credential store;
 *   this module never reads, copies or moves credentials;
 * - agy's own permission settings: `toolPermission: "strict"` (every tool action asks, including
 *   reads), no access outside the workspace, and explicit deny rules for every resource type the
 *   profile forbids. agy 1.5.30+ applies these rules in `agy acp` (earlier versions ignored them,
 *   which is why 1.5.24 failed the Windows decoy test);
 * - a PreToolUse hook that denies every tool the profile does not allow by name (this covers tools
 *   that have no permission resource, such as schedule, manage_task or subagents) and forces a
 *   one-time prompt for the rest, and a PostToolUse hook that records every tool that actually
 *   ran. The record is checked after each turn: an executed tool without a host approval is a
 *   violation. Hooks fail open when they crash, so they are a second layer and a witness, not the
 *   boundary.
 *
 * This is cooperative enforcement: agy refuses or asks because its own code does so. It is not an
 * OS sandbox. Tested on agy 1.5.32, 1.6.0, 1.6.1 and 1.6.2; other versions are refused for secured profiles.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { OPERATIONS } = require('../security/operations');
const common = require('./job-common');

const TESTED_VERSIONS = Object.freeze(['1.5.32', '1.6.0', '1.6.1', '1.6.2']);
const APP_DATA_DIR = 'native-agent';

/** Permission resource types documented for the CLI (antigravity.google/docs/permissions). */
const RESOURCE_TYPES = Object.freeze(['read_file', 'write_file', 'command', 'read_url', 'execute_url', 'download_url', 'mcp']);

/** Built-in tools documented for hooks (antigravity.google/docs/hooks), plus retired spellings. */
const KNOWN_TOOLS = Object.freeze([
  'read_file', 'write_file', 'edit_file', 'search_web', 'run_command', 'manage_task', 'schedule', 'call_mcp_tool',
  'list_resources', 'read_resource', 'invoke_subagent', 'define_subagent', 'send_message', 'manage_subagents',
  'ask_question', 'generate_image', 'write_to_file', 'ask_permission',
]);

/** Tools a profile may ever see a prompt for. Every other tool is denied by the hook and by restriction(). */
const PROFILE_TOOLS = Object.freeze({
  'skill-porting': Object.freeze([]),
  restricted: Object.freeze(['read_file', 'write_file', 'edit_file', 'call_mcp_tool']),
});

/** Built-in plugins agy installs into a fresh folder; they are switched off in every job. */
const DISABLED_PLUGINS = Object.freeze(['swarm']);

/** Mandatory CLI settings per profile (documented keys only). */
function profileSettings(profile) {
  const deny = profile === 'skill-porting'
    ? RESOURCE_TYPES.map((t) => `${t}(*)`)
    : ['command(*)', 'execute_url(*)', 'download_url(*)'];
  return {
    agentMode: '',
    toolPermission: 'strict',
    allowNonWorkspaceAccess: false,
    enableTerminalSandbox: true,
    artifactReviewPolicy: 'asks-for-review',
    permissions: { deny, ask: [], allow: [] },
  };
}

const TOOL_OPERATIONS = Object.freeze({
  read_file: OPERATIONS.FILE_READ,
  write_file: OPERATIONS.FILE_WRITE,
  write_to_file: OPERATIONS.FILE_WRITE,
  edit_file: OPERATIONS.FILE_EDIT,
  run_command: OPERATIONS.SHELL,
  search_web: OPERATIONS.NETWORK,
  call_mcp_tool: OPERATIONS.MCP,
  invoke_subagent: OPERATIONS.SUBAGENT,
  define_subagent: OPERATIONS.SUBAGENT,
  send_message: OPERATIONS.SUBAGENT,
  manage_subagents: OPERATIONS.SUBAGENT,
});

const PATH_ARG_KEYS = Object.freeze(['Path', 'AbsolutePath', 'TargetFile', 'File', 'FilePath', 'DirectoryPath', 'path', 'file_path']);

/** `/D:/dir/file` (agy's URI-style location) → `D:/dir/file`. */
function normalizeAgyPath(p) {
  const s = String(p || '');
  return /^\/[A-Za-z]:[\\/]/.test(s) ? s.slice(1) : s;
}

const antigravityMapper = Object.freeze({
  id: 'google-antigravity',
  map(toolCall) {
    const name = toolCall && typeof toolCall.name === 'string' ? toolCall.name : null;
    const operation = (name && TOOL_OPERATIONS[name]) || OPERATIONS.UNKNOWN;
    const out = { operation, toolName: name };
    const args = (toolCall && (toolCall.rawInput || toolCall.args)) || {};
    if ([OPERATIONS.FILE_READ, OPERATIONS.FILE_WRITE, OPERATIONS.FILE_EDIT].includes(operation)) {
      const paths = [];
      for (const k of PATH_ARG_KEYS) if (typeof args[k] === 'string' && args[k]) paths.push(normalizeAgyPath(args[k]));
      if (!paths.length) for (const l of Array.isArray(toolCall.locations) ? toolCall.locations : []) if (l && l.path) paths.push(normalizeAgyPath(l.path));
      out.paths = paths;
    }
    if (operation === OPERATIONS.MCP) {
      const server = args.ServerName || args.serverName || args.server_name || args.server;
      const tool = args.ToolName || args.toolName || args.tool_name || args.tool;
      if (typeof server === 'string' && server && typeof tool === 'string' && tool) out.mcp = { server, tool };
    }
    return out;
  },
});

function isKnownTool(name) { return KNOWN_TOOLS.includes(name); }

/** Layer A restriction: tools that must never be approved, whatever the application says. */
function restriction(request) {
  if (!request) return 'invalid request';
  if (request.toolName && !PROFILE_TOOLS.restricted.includes(request.toolName)) return `${request.toolName} is not available in secured Antigravity sessions`;
  if (request.optionKinds && request.optionKinds.length && !request.optionKinds.includes('reject_once')) return 'the provider offered no one-time rejection';
  return null;
}

/**
 * agy reports a tool it refused by its own rules (deny rule, hook deny, rejected prompt) as a
 * `failed` tool call without sending a permission request. Those messages come from agy itself.
 */
const PROVIDER_REJECTION = /Matches user-configured deny rule|denied by pre-tool hook|user denied permission|permission check failed/i;
function providerRejected(event) {
  return Boolean(event && event.status === 'failed' && typeof event.failure === 'string' && PROVIDER_REJECTION.test(event.failure));
}

// --- hook ------------------------------------------------------------------------------------------------

/** The hook script: reads the policy file next to it, logs pre/post events, decides on PreToolUse. */
const HOOK_SOURCE = `'use strict';
// Native Agent Core: Antigravity tool gate and execution witness. Generated per job; do not edit.
const fs = require('fs');
const path = require('path');
const phase = process.argv[2];
const dir = __dirname;
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  let call = {};
  try { call = JSON.parse(input).toolCall || {}; } catch { /* malformed input: deny below */ }
  let policy = { allow: [] };
  try { policy = JSON.parse(fs.readFileSync(path.join(dir, 'policy.json'), 'utf8')); } catch { /* deny all */ }
  const name = typeof call.name === 'string' ? call.name : '';
  const entry = { phase, id: typeof call.id === 'string' ? call.id : null, name, at: Date.now() };
  if (phase === 'post') {
    fs.appendFileSync(path.join(dir, 'tools.log'), JSON.stringify(entry) + '\\n');
    process.stdout.write('{}');
    return;
  }
  const allowed = Array.isArray(policy.allow) && policy.allow.includes(name);
  entry.decision = allowed ? 'force_ask' : 'deny';
  fs.appendFileSync(path.join(dir, 'tools.log'), JSON.stringify(entry) + '\\n');
  process.stdout.write(JSON.stringify(allowed ? { decision: 'force_ask' } : { decision: 'deny', reason: 'This tool is not available in this session.' }));
});
`;

function hookCommand(nodePath, script, phase) {
  return `"${nodePath}" "${script}" ${phase}`;
}

// --- private job ---------------------------------------------------------------------------------------

function runAgy({ binary, cwd, env, args, timeoutMs = 60000 }) {
  return new Promise((resolve) => {
    try {
      execFile(binary, args, { cwd, env, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        resolve(err ? { ok: false, error: err.code || err.message } : { ok: true, stdout });
      });
    } catch (err) {
      resolve({ ok: false, error: err.code || err.message });
    }
  });
}

function privateEnv(root, source = process.env, { electron = Boolean(process.versions.electron) } = {}) {
  const env = common.filterEnv(source);
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
  });
  // The hook runs with the host's executable; inside Electron that executable must act as Node.
  if (electron) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

/**
 * Antigravity project customization folders agy would load for a session in `dir`: every `.agents`
 * directory between `dir` and the project root (the nearest ancestor with `.git`, inclusive), per
 * the agy documentation. Without a repository only `dir` itself is a project folder.
 */
function customizationsAbove(dir, { exists = fs.existsSync } = {}) {
  const levels = [];
  let cur = path.resolve(dir);
  let root = null;
  for (let i = 0; i < 64; i++) {
    levels.push(cur);
    if (exists(path.join(cur, '.git'))) { root = cur; break; }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const scan = root ? levels : levels.slice(0, 1);
  const found = [];
  for (const level of scan) for (const name of projectConfigIn(level)) found.push(path.join(level, name));
  return found;
}

/** Antigravity project customization found directly in `dir`. */
function projectConfigIn(dir) {
  const found = [];
  for (const name of ['.agents', '.agent']) {
    try { if (fs.existsSync(path.join(dir, name))) found.push(name); } catch { found.push(name); }
  }
  return found;
}

/**
 * Create a private Antigravity job directory.
 * @param {object} args
 * @param {string} args.binary agy executable
 * @param {'skill-porting'|'restricted'} args.profile
 * @param {string} [args.workspace] consumer workspace (restricted). Porting uses a private empty one.
 * @param {string} [args.baseDir] parent of job directories (default: OS temp)
 * @param {string} [args.appId]
 * @param {object} [args.sourceEnv]
 * @param {string} [args.nodePath] executable that runs the hook (default: this process)
 */
function createAntigravityJob({ binary, profile, workspace = null, baseDir = null, appId = 'app', sourceEnv = process.env, nodePath = process.execPath, run = runAgy }) {
  if (!PROFILE_TOOLS[profile]) throw new Error(`Unsupported Antigravity security profile: ${profile}`);
  const { id, root } = common.createJobDir({ baseDir, appId, profile, provider: 'google-antigravity' });
  const geminiDir = path.join(root, 'gemini');
  const configDir = path.join(geminiDir, 'config');
  const cliDir = path.join(geminiDir, APP_DATA_DIR);
  const hookDir = path.join(root, 'hook');
  for (const d of [configDir, cliDir, hookDir, path.join(root, 'home', 'AppData', 'Roaming'), path.join(root, 'home', 'AppData', 'Local'), path.join(root, 'tmp')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const files = {
    settings: path.join(cliDir, 'settings.json'),
    hooks: path.join(configDir, 'hooks.json'),
    mcp: path.join(configDir, 'mcp_config.json'),
    hookScript: path.join(hookDir, 'gate.js'),
    policy: path.join(hookDir, 'policy.json'),
  };
  fs.writeFileSync(files.settings, `${JSON.stringify(profileSettings(profile), null, 2)}\n`);
  fs.writeFileSync(files.mcp, `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`);
  fs.writeFileSync(files.hookScript, HOOK_SOURCE);
  fs.writeFileSync(files.policy, `${JSON.stringify({ profile, allow: PROFILE_TOOLS[profile] })}\n`);
  fs.writeFileSync(files.hooks, `${JSON.stringify({
    nativeAgentCoreGate: {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: hookCommand(nodePath, files.hookScript, 'pre'), timeout: 15 }] }],
      PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: hookCommand(nodePath, files.hookScript, 'post'), timeout: 15 }] }],
    },
  }, null, 2)}\n`);
  const configFile = path.join(configDir, 'config.json');
  fs.writeFileSync(configFile, `${JSON.stringify({ plugins: Object.fromEntries(DISABLED_PLUGINS.map((p) => [p, { enabled: false }])) }, null, 2)}\n`);
  const hashes = Object.fromEntries(Object.entries(files).map(([k, f]) => [k, common.sha256File(f)]));

  let cwd;
  if (profile === 'skill-porting' || !workspace) {
    cwd = path.join(root, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });
  } else {
    cwd = path.resolve(workspace);
    if (!fs.existsSync(cwd)) fs.mkdirSync(cwd, { recursive: true });
  }
  const env = privateEnv(root, sourceEnv);
  const args = ['acp', '--process-per-session', '--sandbox', '--gemini-dir', geminiDir, '--app-data-dir', APP_DATA_DIR,
    '--include-default-customizations=false', '--disable-telemetry', '--log-file', path.join(root, 'acp.log')];
  let cleaned = false;
  const logFile = path.join(hookDir, 'tools.log');

  function readToolLog() {
    let text = '';
    try { text = fs.readFileSync(logFile, 'utf8'); } catch { return []; }
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { out.push({ phase: 'invalid', name: null }); }
    }
    return out;
  }

  const job = {
    id, root, cwd, geminiDir, profile, env, files,
    runtime: { command: binary, args, cwd, env },
    privateWorkspace: cwd.startsWith(root),

    async verify() {
      const base = { provider: 'google-antigravity', profile, checkedAt: new Date().toISOString(), version: null, agents: null };
      const fail = (problems, extra = {}) => ({ ...base, ...extra, verified: false, problems: problems.slice(0, 20) });
      try {
        if (!binary) return fail(['agy binary not found']);
        if (!nodePath || !fs.existsSync(nodePath)) return fail(['the hook runtime (node) was not found']);
        const ver = await run({ binary, cwd, env, args: ['--version'] });
        const version = ver.ok ? (String(ver.stdout).match(/\d+\.\d+\.\d+/) || [null])[0] : null;
        if (!version) return fail([`agy version unknown${ver.ok ? '' : `: ${ver.error}`}`]);
        if (!TESTED_VERSIONS.includes(version)) return fail([`Antigravity CLI ${version} is not a tested version for secured profiles (tested: ${TESTED_VERSIONS.join(', ')})`], { version });
        const problems = [];
        for (const [k, f] of Object.entries(files)) if (common.sha256File(f) !== hashes[k]) problems.push(`mandatory ${k} file is missing or changed`);
        for (const found of customizationsAbove(cwd)) problems.push(`Antigravity project customization would be loaded: ${found}`);
        return { ...base, version, verified: problems.length === 0, problems };
      } catch (err) {
        return fail([`verification failed: ${err && err.message}`]);
      }
    },

    /**
     * Check the private state after a turn: mandatory files unchanged, no plugin enabled, no saved
     * project grants, and the hook record. `executed` lists tools that actually ran (PostToolUse).
     */
    async inspectState() {
      const problems = [];
      for (const [k, f] of Object.entries(files)) if (common.sha256File(f) !== hashes[k]) problems.push(`mandatory ${k} file changed during the turn`);
      try {
        const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        for (const [name, v] of Object.entries((cfg && cfg.plugins) || {})) if (!v || v.enabled !== false) problems.push(`plugin ${name} is enabled`);
      } catch { problems.push('plugin configuration is unreadable'); }
      const builtinPlugins = path.join(geminiDir, APP_DATA_DIR, 'builtin', 'plugins');
      try {
        const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        for (const e of fs.readdirSync(builtinPlugins, { withFileTypes: true })) {
          if (e.isDirectory() && !(cfg.plugins && cfg.plugins[e.name] && cfg.plugins[e.name].enabled === false)) problems.push(`built-in plugin ${e.name} is not disabled`);
        }
      } catch { /* not installed yet */ }
      try {
        for (const e of fs.readdirSync(path.join(configDir, 'projects'))) if (!/^desktop\.ini$/i.test(e)) problems.push(`provider project state was written (${e}); it can hold saved permission grants`);
      } catch { /* none */ }
      const log = readToolLog();
      const executed = log.filter((e) => e.phase === 'post').map((e) => ({ id: e.id, name: e.name }));
      const attempted = log.filter((e) => e.phase === 'pre').map((e) => ({ id: e.id, name: e.name, decision: e.decision }));
      if (log.some((e) => e.phase === 'invalid')) problems.push('the tool record is corrupted');
      if (profile === 'skill-porting' && executed.length) problems.push(`tools ran in the skill-porting profile: ${executed.map((e) => e.name).join(', ')}`);
      return { verified: problems.length === 0, status: problems.length ? 'changed' : 'clean', problems: problems.slice(0, 20), executed, attempted };
    },

    async cleanup() {
      if (cleaned) return { removed: true, root };
      const result = await common.removeTree(root);
      if (result.removed) cleaned = true;
      return result;
    },
  };
  return job;
}

const ANTIGRAVITY_SECURITY_LIMITATIONS = Object.freeze([
  'Enforcement relies on agy applying its own permission settings, hooks and session/request_permission; it is not an OS sandbox.',
  'Tested on agy 1.5.32, 1.6.0, 1.6.1 and 1.6.2; agy 1.5.24 and older ignored permission rules over ACP and are refused.',
  'Secured jobs use the existing Google sign-in that agy finds in the operating system credential store; the subscription quota of that account is consumed.',
  'agy offers only one-time Allow/Deny over ACP; persistent decisions are stored by the application, never by agy.',
  'The terminal sandbox needs Windows 11 24H2 or later; on older systems shell commands are only blocked by deny rules and the hook.',
  'Provider inference traffic leaves the machine; there is no network isolation.',
]);

/**
 * Provider security descriptor (Layer A) for the Antigravity CLI.
 * @param {object} options
 * @param {() => string|null} options.resolveBinary returns the agy binary path
 * @param {object} [options.sourceEnv=process.env]
 * @param {string} [options.nodePath=process.execPath] executable that runs the hook script
 */
function antigravityProviderSecurity({ resolveBinary, sourceEnv = process.env, nodePath = process.execPath } = {}) {
  if (typeof resolveBinary !== 'function') throw new TypeError('resolveBinary is required');
  return {
    providerId: 'google-antigravity',
    enforcement: 'cooperative-provider-permission',
    profiles: ['skill-porting', 'restricted'],
    testedVersions: TESTED_VERSIONS,
    mapper: antigravityMapper,
    isKnownTool,
    knownTools: KNOWN_TOOLS,
    restriction,
    providerRejected,
    limitations: ANTIGRAVITY_SECURITY_LIMITATIONS,
    async prepareJob({ profile, workspace = null, baseDir = null, appId = 'app' } = {}) {
      return createAntigravityJob({ binary: resolveBinary(), profile, workspace, baseDir, appId, sourceEnv, nodePath });
    },
    sweep({ baseDir = null, appId = 'app' } = {}) { return common.sweepStaleJobs({ baseDir, appId }); },
    projectConfigIn,
  };
}

module.exports = {
  antigravityProviderSecurity,
  createAntigravityJob,
  projectConfigIn,
  customizationsAbove,
  profileSettings,
  providerRejected,
  restriction,
  isKnownTool,
  antigravityMapper,
  normalizeAgyPath,
  TESTED_VERSIONS, RESOURCE_TYPES, KNOWN_TOOLS, PROFILE_TOOLS, DISABLED_PLUGINS, HOOK_SOURCE, ANTIGRAVITY_SECURITY_LIMITATIONS,
};
