'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { skillError } = require('./errors');

function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** Deterministic JSON: object keys sorted, undefined dropped. Used for hashes and fingerprints. */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v === undefined ? null : v)).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function hashJson(value) {
  return sha256(stableStringify(value));
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function randomId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

function slugify(text, fallback = 'item') {
  const slug = String(text || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || fallback;
}

/**
 * Normalize a POSIX-style relative path from an untrusted source.
 * Rejects absolute paths, drive letters, NUL, backslash tricks and `..` segments.
 */
function safeRelativePath(input, { allowEmpty = false } = {}) {
  const raw = String(input == null ? '' : input);
  if (raw.includes('\0')) throw skillError('PATH_UNSAFE', 'Path contains a NUL byte.');
  const unified = raw.replace(/\\/g, '/');
  if (/^[a-zA-Z]:/.test(unified) || unified.startsWith('/') || unified.startsWith('//')) {
    throw skillError('PATH_UNSAFE', `Absolute paths are not allowed: ${raw}`);
  }
  const parts = [];
  for (const part of unified.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw skillError('PATH_UNSAFE', `Path traversal is not allowed: ${raw}`);
    parts.push(part);
  }
  const out = parts.join('/');
  if (!out && !allowEmpty) throw skillError('PATH_UNSAFE', 'Path is empty.');
  return out;
}

/** Resolve `target` relative to the directory of `fromFile` inside a virtual POSIX tree. Returns null if it escapes. */
function resolveVirtual(fromFile, target) {
  const base = path.posix.dirname(fromFile);
  const joined = path.posix.normalize(path.posix.join(base === '.' ? '' : base, target));
  if (joined.startsWith('../') || joined === '..' || path.posix.isAbsolute(joined)) return null;
  return joined.replace(/^\.\//, '');
}

function isInside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const SECRET_PATTERNS = [
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[redacted:github-token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[redacted:github-token]'],
  [/\b(sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,})\b/g, '[redacted:api-key]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted:aws-key]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[redacted:google-key]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[redacted:slack-token]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted:private-key]'],
  [/Bearer\s+[A-Za-z0-9._~+/-]{8,}=*/g, 'Bearer [redacted]'],
  [/\b(authorization|x-api-key|api[_-]?key|access[_-]?token|secret|password|passwd|cookie)(["']?\s*[:=]\s*["']?)(?!\[redacted)([^\s"',;]{6,})/gi, '$1$2[redacted]'],
  [/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[redacted]@'],
];

/** Redact common credential shapes from text. Applied to prompts, errors and logs. */
function redactSecrets(text) {
  let out = String(text == null ? '' : text);
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

function containsSecret(text) {
  return redactSecrets(text) !== String(text == null ? '' : text);
}

function nowIso(now) {
  return (typeof now === 'function' ? now() : new Date()).toISOString();
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw skillError('CANCELLED', 'Operation cancelled.');
}

/** Combine an optional caller signal with a timeout. Works on Node 20.0 without AbortSignal.any. */
function linkedSignal(signal, timeoutMs) {
  const controller = new AbortController();
  let timer = null;
  let timedOut = false;
  const onAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => { timedOut = true; controller.abort(new Error('timeout')); }, timeoutMs);
    if (timer.unref) timer.unref();
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose() {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
  };
}

/** Run async tasks with bounded concurrency. Stops scheduling new work when the signal aborts. */
async function mapLimit(items, limit, fn, signal) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      throwIfAborted(signal);
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

/** Rough token estimate (chars / 4). Hosts can inject their own tokenizer. */
function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

module.exports = {
  sha256,
  stableStringify,
  hashJson,
  clone,
  randomId,
  slugify,
  safeRelativePath,
  resolveVirtual,
  isInside,
  redactSecrets,
  containsSecret,
  nowIso,
  throwIfAborted,
  linkedSignal,
  mapLimit,
  estimateTokens,
};
