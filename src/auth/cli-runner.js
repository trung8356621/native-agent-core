'use strict';

const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { NativeAgentError } = require('./errors');

/**
 * Hidden, owned provider CLI processes for status checks and authentication.
 *
 * - never a shell, never a visible console (`windowsHide`), absolute executables only (.cmd/.bat refused);
 * - stdin closed by default, so a CLI that unexpectedly asks for input gets EOF instead of hanging;
 * - every process started here is tracked; cancel/timeout terminates that process tree only — never a
 *   provider process this library did not start;
 * - output is parsed line by line (ANSI stripped) and handed to the caller's parser; nothing is logged here.
 */
const OWNED = new Map(); // pid -> { command, startedAt, purpose }

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

function stripAnsi(text) {
  return String(text).replace(ANSI, '');
}

function assertSpawnable(command) {
  if (!command || !path.isAbsolute(command)) throw new NativeAgentError('invalid_provider_config', 'Provider executable must be an absolute path.');
  if (/\.(cmd|bat|ps1|sh)$/i.test(command)) throw new NativeAgentError('invalid_provider_config', 'Provider executable must be a native binary, not a shell script.');
}

/** Terminates one owned process and its children. Never touches unowned processes. */
function killOwnedTree(child, { platform = process.platform, execFileImpl = execFile } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (!pid || !OWNED.has(pid)) return;
  if (platform === 'win32') {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    try {
      execFileImpl(path.join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    } catch { /* fall through */ }
    try { child.kill(); } catch { /* already gone */ }
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* gone */ }
  const t = setTimeout(() => { try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* gone */ } }, 2000);
  if (t.unref) t.unref();
}

/**
 * Starts a hidden CLI.
 * @returns {{ pid: number|null, done: Promise<{ code: number|null, signal: string|null, lines: string[], outcome: 'exited'|'cancelled'|'timeout'|'failed', error?: Error }>, cancel(reason?: string): void }}
 */
function runHidden({
  command, args = [], env = {}, cwd, timeoutMs = 30000, signal = null, onLine = null,
  purpose = 'status', keepLines = 200, spawnImpl = spawn, platform = process.platform,
} = {}) {
  assertSpawnable(command);
  const lines = [];
  let child;
  let outcome = null;
  let failure = null;
  let timer = null;
  let partial = { out: '', err: '' };

  const done = new Promise((resolve) => {
    try {
      child = spawnImpl(command, args.map(String), {
        cwd: cwd || path.dirname(command),
        env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ code: null, signal: null, lines, outcome: 'failed', error: new NativeAgentError('provider_unavailable', `Could not start provider CLI: ${err.code || err.message}`) });
      return;
    }
    if (child.pid) OWNED.set(child.pid, { command: path.basename(command), startedAt: Date.now(), purpose });

    const feed = (stream, chunk) => {
      const text = stripAnsi(partial[stream] + chunk.toString('utf8'));
      const parts = text.split(/\r\n|\n|\r/);
      partial[stream] = parts.pop();
      for (const raw of parts) emitLine(raw, stream);
    };
    const emitLine = (raw, stream) => {
      const line = raw.replace(/\s+$/, '');
      if (!line.trim()) return;
      lines.push(line);
      if (lines.length > keepLines) lines.shift();
      if (typeof onLine === 'function' && !outcome) {
        try { onLine(line, stream); } catch (err) { stop('failed', err); }
      }
    };
    child.stdout && child.stdout.on('data', (c) => feed('out', c));
    child.stderr && child.stderr.on('data', (c) => feed('err', c));
    child.once('error', (err) => {
      if (!failure) failure = new NativeAgentError('provider_unavailable', `Provider CLI failed to start: ${err.code || err.message}`);
      outcome = outcome || 'failed';
    });
    child.once('close', (code, sig) => {
      if (partial.out) emitLine(partial.out, 'out');
      if (partial.err) emitLine(partial.err, 'err');
      if (timer) clearTimeout(timer);
      if (child.pid) OWNED.delete(child.pid);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ code, signal: sig, lines, outcome: outcome || 'exited', ...(failure ? { error: failure } : {}) });
    });
    if (timeoutMs > 0) timer = setTimeout(() => stop('timeout'), timeoutMs);
  });

  function stop(kind, err = null) {
    if (outcome) return;
    outcome = kind;
    if (err) failure = err;
    killOwnedTree(child, { platform });
  }
  function onAbort() { stop('cancelled'); }
  if (signal) {
    if (signal.aborted) setImmediate(onAbort);
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  return {
    get pid() { return child ? child.pid || null : null; },
    done,
    cancel(reason = 'cancelled') { stop(reason === 'timeout' ? 'timeout' : 'cancelled'); },
    fail(err) { stop('failed', err); },
  };
}

/** Convenience: run to completion and return `{ code, lines, outcome }`. */
async function runToEnd(options) {
  return runHidden(options).done;
}

/** Processes this library started and that are still running (diagnostics and leak tests). */
function ownedProcesses() {
  return [...OWNED.entries()].map(([pid, v]) => ({ pid, command: v.command, purpose: v.purpose, startedAt: new Date(v.startedAt).toISOString() }));
}

/**
 * Lines that look like an interactive question. A flow that meets one it does not recognise stops instead of
 * guessing an answer (provider CLIs change their menus between releases).
 */
const PROMPT_LIKE = [
  /^\s*(?:[❯›>]|\(?\d{1,2}[.)])\s+\S/,       // numbered or arrow menus
  /\?\s*(?:\(y\/n\)|\[y\/n\]|\(yes\/no\))?\s*$/i,
  /:\s*$/,                                    // "Paste the code:" style
  /\b(select|choose|pick)\b.*\b(option|method|account|one)\b/i,
  /\bpress enter\b/i,
];

function looksLikePrompt(line) {
  return PROMPT_LIKE.some((re) => re.test(String(line)));
}

module.exports = { runHidden, runToEnd, ownedProcesses, killOwnedTree, stripAnsi, looksLikePrompt, assertSpawnable, OWNED };
