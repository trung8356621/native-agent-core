'use strict';

/**
 * No-tools isolation for OpenCode sessions (used by skill porting).
 *
 * Why: OpenCode's built-in agents ship with the rule `* * allow`, so file writes, edits and shell
 * commands run inside OpenCode without an ACP permission request. ACP permission callbacks only see
 * actions OpenCode itself marks `ask`, so the host policy alone cannot stop them.
 *
 * How: write a project `opencode.json` that denies every known tool action into the session
 * directory, then ask a private OpenCode server for the effective rules of every agent
 * (`opencode --standalone debug agents`, run in that directory; without --standalone the answer
 * comes from the background service and its own directory) and require that every known action,
 * and every action any rule names, resolves to `deny`. Anything else (command failure,
 * unparsable output, a later allow/ask rule, an untested OpenCode version, MCP servers or plugins
 * in the effective config) is "not verified" and callers must fail closed.
 *
 * Limits, verified with canaries on OpenCode 2.5.1:
 * - `"*": "deny"` cannot be used: the free model gateway then refuses every request ("Free usage
 *   limit reached"). The config therefore lists actions one by one, and an action OpenCode adds
 *   later would fall back to its default allow. That is why the version is pinned to tested ones
 *   and why the porting adapter also aborts on any tool that starts executing.
 * - OpenCode 2.5.1 also exposes a Code Mode `execute` tool (JavaScript that reaches inner tools such
 *   as `automation.create`, which schedules shell commands). It is denied here. With `execute`
 *   denied, the free model gateway refuses every request, so free OpenCode models cannot run in a
 *   verified no-tools session: porting through them fails closed with a provider error.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const CONFIG_FILE = 'opencode.json';
/** OpenCode versions whose tool actions were enumerated and canary-tested. */
const TESTED_VERSIONS = Object.freeze(['2.5.1']);

/** Every tool action OpenCode 2.5.1 knows, plus legacy aliases. Each is denied explicitly. */
const DENY_ACTIONS = Object.freeze([
  'read', 'edit', 'write', 'patch', 'apply_patch', 'multiedit', 'bash', 'shell', 'grep', 'glob', 'list',
  'webfetch', 'websearch', 'codesearch', 'task', 'subagent', 'skill', 'todowrite', 'todoread',
  'external_directory', 'lsp', 'question', 'batch', 'browser', 'doom_loop', 'mcp', 'plan_enter', 'plan_exit',
  'notebook', 'execute', 'automation', 'codemode',
]);
const ISOLATION_CONFIG = Object.freeze({
  $schema: 'https://opencode.ai/config.json',
  permission: Object.freeze(Object.fromEntries(DENY_ACTIONS.map((a) => [a, 'deny']))),
});

/** Config aliases OpenCode rewrites to a canonical action (write -> edit, bash -> shell, ...). */
const ACTION_ALIASES = Object.freeze({ write: 'edit', patch: 'edit', apply_patch: 'edit', bash: 'shell', task: 'subagent' });
/** Canonical actions checked for every agent, in addition to every action named by an agent rule. */
const CHECK_ACTIONS = Object.freeze(DENY_ACTIONS.filter((a) => !ACTION_ALIASES[a]));
const CHECK_RESOURCES = Object.freeze(['*', 'file.txt', 'C:/outside/file.txt', '/etc/passwd', '.env', 'a.env.example', 'echo canary']);

function globToRegex(glob) {
  const escaped = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

/** OpenCode evaluates permission rules in order and the last matching rule wins. */
function effectiveDecision(rules, action, resource) {
  let decision = null;
  for (const r of rules) {
    if (!r || typeof r !== 'object') continue;
    if (globToRegex(r.action).test(action) && globToRegex(r.resource).test(resource)) decision = r.effect;
  }
  return decision;
}

/**
 * Evaluate `opencode debug agents` output. Returns { verified, agents, problems }.
 * Verified only if there is at least one agent and every (agent, action, resource) resolves to deny.
 */
function evaluateAgents(agents) {
  const problems = [];
  if (!Array.isArray(agents) || agents.length === 0) return { verified: false, agents: 0, problems: ['no agents reported'] };
  for (const agent of agents) {
    const rules = agent && Array.isArray(agent.permissions) ? agent.permissions : null;
    if (!rules) { problems.push(`${agent && agent.id}: no permission rules`); continue; }
    const named = rules.map((r) => r && r.action).filter((a) => typeof a === 'string' && !/[*?]/.test(a));
    for (const action of new Set([...CHECK_ACTIONS, ...named])) {
      for (const resource of CHECK_RESOURCES) {
        const d = effectiveDecision(rules, action, resource);
        if (d !== 'deny') { problems.push(`${agent.id}: ${action} ${resource} -> ${d || 'none'}`); break; }
      }
    }
  }
  return { verified: problems.length === 0, agents: agents.length, problems: problems.slice(0, 20) };
}

function parseJsonArray(stdout) { return parseAgentsOutput(stdout); }

function parseAgentsOutput(stdout) {
  const text = String(stdout || '');
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end < start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

/** Write the deny-all project config. Refuses to overwrite a different existing config. */
function prepareWorkspace(workspace) {
  fs.mkdirSync(workspace, { recursive: true });
  const file = path.join(workspace, CONFIG_FILE);
  const body = `${JSON.stringify(ISOLATION_CONFIG, null, 2)}\n`;
  if (fs.existsSync(file)) {
    let current = null;
    try { current = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* treated as different */ }
    if (!current || Object.keys(current).some((k) => !['$schema', 'permission'].includes(k))) {
      return { ok: false, file, reason: 'workspace already has a different opencode.json; use a dedicated workspace for porting' };
    }
    if (JSON.stringify(current.permission) !== JSON.stringify(ISOLATION_CONFIG.permission)) {
      // Only an isolation config written by an older version of this module is replaced.
      if (!(current.permission && typeof current.permission === 'object' && Object.values(current.permission).every((v) => v === 'deny'))) {
        return { ok: false, file, reason: 'workspace already has a different opencode.json; use a dedicated workspace for porting' };
      }
      fs.writeFileSync(file, body);
    }
    return { ok: true, file };
  }
  fs.writeFileSync(file, body);
  return { ok: true, file };
}

/** Run an OpenCode CLI command on a private server in `cwd`. args: ['debug','agents'] etc. */
function runOpenCode({ binary, cwd, env, args, timeoutMs = 90000 }) {
  return new Promise((resolve) => {
    execFile(binary, args, { cwd, env, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? { ok: false, error: err.code || err.message } : { ok: true, stdout });
    });
  });
}

const PLUGIN_DIRS = ['plugin', 'plugins', 'tool', 'tools', 'agent', 'agents'];
const TOOL_KEYS = ['mcp', 'plugin', 'plugins', 'tools', 'agent', 'agents', 'mode', 'command'];

/**
 * Inspect `opencode debug config` sources: any MCP server, plugin, custom tool or agent definition
 * could add tools that the deny list does not name. `trustedPlugins` lists plugin file or folder
 * names the host has reviewed (e.g. a status-bar hook) and accepts.
 */
function evaluateConfigSources(sources, { workspaceFile, trustedPlugins = [], listDir = defaultListDir } = {}) {
  const problems = [];
  if (!Array.isArray(sources)) return ['opencode debug config output is not a list'];
  const trusted = new Set(trustedPlugins.map(String));
  for (const s of sources) {
    if (!s || typeof s !== 'object') continue;
    if (s.type === 'directory' && s.path) {
      for (const sub of PLUGIN_DIRS) {
        for (const name of listDir(path.join(s.path, sub))) {
          const id = name.replace(/\.(m?js|ts)$/i, '');
          if (!trusted.has(name) && !trusted.has(id)) problems.push(`untrusted ${sub} entry in ${s.path}: ${name}`);
        }
      }
    }
    if (s.type === 'document') {
      const same = workspaceFile && s.path && path.resolve(s.path).toLowerCase() === path.resolve(workspaceFile).toLowerCase();
      for (const key of Object.keys(s.info || {})) {
        if (TOOL_KEYS.includes(key)) problems.push(`config ${same ? 'workspace' : s.path} defines ${key}`);
      }
    }
  }
  return problems;
}

function defaultListDir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

/**
 * Prepare and verify no-tools isolation for `workspace`. Never throws; returns
 * { verified, mode, provider, workspace, checkedAt, agents, problems }.
 */
async function verifyOpenCodeIsolation({ binary, workspace, env, run = runOpenCode, trustedPlugins = [], listDir = defaultListDir, now = () => new Date().toISOString() }) {
  const base = { mode: 'no_tools', provider: 'opencode', workspace, checkedAt: now() };
  const fail = (problems, extra = {}) => ({ ...base, verified: false, agents: 0, ...extra, problems });
  try {
    if (!binary) return fail(['opencode binary not found']);
    fs.mkdirSync(workspace, { recursive: true });
    const ver = await run({ binary, cwd: workspace, env, args: ['--version'] });
    const version = ver.ok ? (String(ver.stdout).match(/\d+\.\d+\.\d+/) || [null])[0] : null;
    if (!version) return fail([`opencode version unknown${ver.ok ? '' : `: ${ver.error}`}`]);
    if (!TESTED_VERSIONS.includes(version)) return fail([`untested OpenCode version ${version}: new tools would fall back to the default allow rule (tested: ${TESTED_VERSIONS.join(', ')})`], { version });
    const prep = prepareWorkspace(workspace);
    if (!prep.ok) return fail([prep.reason], { version });
    const cfg = await run({ binary, cwd: workspace, env, args: ['--standalone', 'debug', 'config'] });
    if (!cfg.ok) return fail([`opencode debug config failed: ${cfg.error}`], { version });
    const sources = parseJsonArray(cfg.stdout);
    const configProblems = evaluateConfigSources(sources, { workspaceFile: prep.file, trustedPlugins, listDir });
    if (!sources || !sources.some((s) => s && s.type === 'document' && s.path && path.resolve(s.path).toLowerCase() === path.resolve(prep.file).toLowerCase())) {
      configProblems.push('OpenCode did not load the workspace isolation config');
    }
    const res = await run({ binary, cwd: workspace, env, args: ['--standalone', 'debug', 'agents'] });
    if (!res.ok) return fail([...configProblems, `opencode debug agents failed: ${res.error}`], { version });
    const agents = parseAgentsOutput(res.stdout);
    if (!agents) return fail([...configProblems, 'opencode debug agents output is not JSON'], { version });
    const result = evaluateAgents(agents);
    const problems = [...configProblems, ...result.problems].slice(0, 20);
    return { ...base, version, agents: result.agents, verified: result.verified && configProblems.length === 0, problems };
  } catch (err) {
    return fail([`isolation check failed: ${err && err.message}`]);
  }
}

module.exports = {
  ISOLATION_CONFIG, CONFIG_FILE, CHECK_ACTIONS, CHECK_RESOURCES, DENY_ACTIONS, TESTED_VERSIONS, ACTION_ALIASES,
  effectiveDecision, evaluateAgents, evaluateConfigSources, parseAgentsOutput, prepareWorkspace, verifyOpenCodeIsolation,
};
