'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { filteredEnv } = require('./env');

/** Finds the official `agy` binary: explicit setting, PATH, then the installer's default location. */
function resolveAgyBinary(configuredPath, { env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  const names = platform === 'win32' ? ['agy.exe'] : ['agy'];
  const candidates = [];
  if (configuredPath) candidates.push(configuredPath);
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter)) {
    if (dir) for (const n of names) candidates.push(path.join(dir, n));
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.join(local, 'agy', 'bin', 'agy.exe'));
  } else {
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'agy'));
  }
  return candidates.find((c) => {
    try { return exists(c); } catch { return false; }
  }) || null;
}

function readVersion(binary, timeoutMs = 15000) {
  return new Promise((resolve) => {
    try {
      execFile(binary, ['--version'], { timeout: timeoutMs, windowsHide: true, env: filteredEnv() }, (err, stdout) => {
        if (err) return resolve(null);
        resolve(String(stdout).trim().split(/\r?\n/)[0] || null);
      });
    } catch {
      resolve(null); // e.g. spawn EINVAL for .cmd/.bat on Windows (no shell is ever used)
    }
  });
}

/**
 * Builds the argument list for `agy acp`. Arguments are passed as an array (never through a shell) and
 * contain no user text. --process-per-session is required for client-configured HTTP MCP servers.
 * --dangerously-skip-permissions is never used. With `environment` (see agy-environment.js) the runtime uses
 * the Desktop's dedicated Antigravity folder instead of the personal one (B-18).
 */
function agyAcpArgs({ sandbox = true, logFile = null, environment = null } = {}) {
  const args = ['acp', '--process-per-session'];
  if (sandbox) args.push('--sandbox');
  if (environment) {
    if (!path.isAbsolute(environment.geminiDir)) throw new Error('gemini dir must be absolute');
    args.push('--gemini-dir', environment.geminiDir, '--app-data-dir', environment.appDataDir,
      '--include-default-customizations=false', '--disable-telemetry');
  }
  if (logFile) args.push('--log-file', logFile);
  return args;
}

/** Spawns a native runtime in an isolated working directory with a filtered environment. */
function spawnRuntime(binary, args, { cwd }) {
  fs.mkdirSync(cwd, { recursive: true });
  return spawn(binary, args, {
    cwd,
    env: filteredEnv(),
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/**
 * Finds an official `codex` CLI binary: settings override, PATH, then common install locations.
 * Optional — `@agentclientprotocol/codex-acp` ships a bundled Codex; CODEX_PATH overrides it.
 */
function resolveCodexBinary(configuredPath, { env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  const names = platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex'];
  const candidates = [];
  if (configuredPath) candidates.push(configuredPath);
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter)) {
    if (dir) for (const n of names) candidates.push(path.join(dir, n));
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const roaming = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    candidates.push(path.join(local, 'Programs', 'codex', 'codex.exe'));
    candidates.push(path.join(roaming, 'npm', 'codex.cmd'));
    candidates.push(path.join(roaming, 'npm', 'codex.exe'));
  } else {
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'codex'));
    candidates.push('/usr/local/bin/codex');
  }
  return candidates.find((c) => {
    try { return exists(c); } catch { return false; }
  }) || null;
}

function moduleSearchRoots(extraRoots = []) {
  const roots = [];
  const add = (dir) => { if (dir && !roots.includes(dir)) roots.push(dir); };
  for (const root of extraRoots) add(root);
  // Installed package: <pkg>/src/runtime → <pkg>
  add(path.join(__dirname, '..', '..'));
  // Consumer that depends on this package: walk up to the nearest node_modules.
  let dir = path.join(__dirname, '..', '..');
  for (let i = 0; i < 6; i++) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
    add(dir);
  }
  add(process.cwd());
  return roots;
}

function findPackageFile(relParts, { exists = fs.existsSync, roots = moduleSearchRoots() } = {}) {
  for (const root of roots) {
    const candidate = path.join(root, 'node_modules', ...relParts);
    try { if (exists(candidate)) return candidate; } catch { /* next */ }
    const nested = path.join(root, ...relParts);
    try { if (exists(nested)) return nested; } catch { /* next */ }
  }
  return null;
}

/** Absolute path to the pinned `@agentclientprotocol/codex-acp` entry script (ACP stdio adapter). */
function resolveCodexAcpEntry({ exists = fs.existsSync, roots } = {}) {
  return findPackageFile(['@agentclientprotocol', 'codex-acp', 'dist', 'index.js'], { exists, roots: roots || moduleSearchRoots() });
}

/** Native Codex CLI shipped with the pinned `@openai/codex` dependency (same binary family the adapter bundles). */
const CODEX_NATIVE_PACKAGES = {
  'win32-x64': ['@openai/codex-win32-x64', 'x86_64-pc-windows-msvc'],
  'win32-arm64': ['@openai/codex-win32-arm64', 'aarch64-pc-windows-msvc'],
  'linux-x64': ['@openai/codex-linux-x64', 'x86_64-unknown-linux-musl'],
  'linux-arm64': ['@openai/codex-linux-arm64', 'aarch64-unknown-linux-musl'],
  'darwin-x64': ['@openai/codex-darwin-x64', 'x86_64-apple-darwin'],
  'darwin-arm64': ['@openai/codex-darwin-arm64', 'aarch64-apple-darwin'],
};
function resolveBundledCodexNative({ platform = process.platform, arch = process.arch, exists = fs.existsSync } = {}) {
  const hit = CODEX_NATIVE_PACKAGES[`${platform}-${arch}`];
  if (!hit) return null;
  const [pkg, triple] = hit;
  const binName = platform === 'win32' ? 'codex.exe' : 'codex';
  return findPackageFile([...pkg.split('/'), 'vendor', triple, 'bin', binName], { exists });
}

/**
 * Resolves a real OpenCode native binary. On Windows, npm shims (`opencode.cmd` / POSIX wrapper) are not
 * spawnable without a shell — prefer `@opencode/cli/bin/opencode.exe` next to the shim.
 */
function resolveOpencodeNativeFromShim(shimPath, { platform = process.platform, exists = fs.existsSync } = {}) {
  if (!shimPath) return null;
  const dir = path.dirname(shimPath);
  const nested = platform === 'win32'
    ? path.join(dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')
    : path.join(dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode');
  try { if (exists(nested)) return nested; } catch { /* next */ }
  return null;
}

/**
 * Finds OpenCode CLI: settings override, PATH (resolving npm shims to .exe), then npm-global defaults.
 */
function resolveOpencodeBinary(configuredPath, { env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  const names = platform === 'win32' ? ['opencode.exe', 'opencode.cmd', 'opencode'] : ['opencode'];
  const candidates = [];
  if (configuredPath) candidates.push(configuredPath);
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const n of names) candidates.push(path.join(dir, n));
    candidates.push(platform === 'win32'
      ? path.join(dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')
      : path.join(dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode'));
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const roaming = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    candidates.push(path.join(local, 'Programs', 'opencode', 'opencode.exe'));
    candidates.push(path.join(roaming, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'));
  } else {
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'opencode'));
    candidates.push('/usr/local/bin/opencode');
  }

  for (const c of candidates) {
    try {
      if (!exists(c)) continue;
    } catch { continue; }
    const base = path.basename(c).toLowerCase();
    if (platform === 'win32' && (base === 'opencode.cmd' || base === 'opencode')) {
      const native = resolveOpencodeNativeFromShim(c, { platform, exists });
      if (native) return native;
      continue; // never spawn .cmd / POSIX npm shim without a shell
    }
    if (platform === 'win32' && !base.endsWith('.exe')) continue;
    return c;
  }
  return null;
}

/** Args for `opencode acp` (stdio ACP v1). Never shell-interpolated. */
function opencodeAcpArgs({ printLogs = false } = {}) {
  return printLogs ? ['--print-logs', 'acp'] : ['acp'];
}

module.exports = {
  resolveAgyBinary, readVersion, agyAcpArgs, spawnRuntime,
  resolveCodexBinary, resolveCodexAcpEntry, resolveBundledCodexNative,
  resolveOpencodeBinary, resolveOpencodeNativeFromShim, opencodeAcpArgs,
  moduleSearchRoots, findPackageFile,
};
