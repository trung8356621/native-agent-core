'use strict';

/**
 * Path canonicalization for permission decisions.
 *
 * A permission rule is only as strong as the comparison behind it, so every path a provider names is
 * reduced to one canonical absolute form before it is compared with allowed roots or exclusions:
 * - relative paths are resolved against the session directory, `.`/`..` are collapsed;
 * - the deepest existing ancestor is resolved with the native realpath, which follows symlinks,
 *   junctions and other reparse points and returns the on-disk spelling (8.3 short names expand);
 * - Windows comparisons are case-insensitive;
 * - forms that cannot be compared safely are refused instead of guessed: device paths (`\\.\`,
 *   `\\?\GLOBALROOT`), reserved device names (CON, NUL, COM1 ...), alternate data streams
 *   (`file.txt:stream`), UNC shares unless allowed, NUL bytes, trailing dots or spaces in a segment
 *   (Windows silently strips them) and short-name segments (`PROGRA~1`) that do not exist yet.
 *
 * Remaining limit (documented in docs/SECURITY_MODEL.md): the check is a point-in-time check. A
 * process that can change the filesystem between this check and the provider's own access (a race,
 * for example swapping a directory for a junction) is outside what a cooperative gate can stop.
 */

const fs = require('node:fs');
const path = require('node:path');

const RESERVED_WIN_NAMES = new Set([
  'con', 'prn', 'aux', 'nul', 'conin$', 'conout$', 'clock$',
  'com0', 'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9', 'com¹', 'com²', 'com³',
  'lpt0', 'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9', 'lpt¹', 'lpt²', 'lpt³',
]);

class PathError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function pathApi(platform) { return platform === 'win32' ? path.win32 : path.posix; }

/**
 * Turn a raw path into a canonical absolute path. Throws PathError (code: INVALID_PATH, DEVICE_PATH,
 * UNC_PATH, ALTERNATE_STREAM, AMBIGUOUS_PATH, RELATIVE_WITHOUT_BASE) when the path cannot be
 * compared safely.
 *
 * @param {string} input
 * @param {object} [opts]
 * @param {string} [opts.cwd] base for relative paths (required for relative input)
 * @param {string} [opts.platform]
 * @param {boolean} [opts.allowUnc=false]
 * @param {(p: string) => string} [opts.realpath] native realpath (tests inject one)
 * @param {(p: string) => boolean} [opts.exists]
 */
function canonicalizePath(input, opts = {}) {
  const platform = opts.platform || process.platform;
  const api = pathApi(platform);
  const win = platform === 'win32';
  if (typeof input !== 'string' || !input.trim()) throw new PathError('INVALID_PATH', 'empty path');
  if (input.includes('\0')) throw new PathError('INVALID_PATH', 'path contains a NUL byte');
  let raw = input;
  if (/^file:\/\//i.test(raw)) {
    try { raw = require('node:url').fileURLToPath(raw); } catch { throw new PathError('INVALID_PATH', 'unparsable file URL'); }
  }
  if (win) raw = stripWinPrefix(raw, opts);
  if (!api.isAbsolute(raw)) {
    if (win && /^[a-z]:(?![\\/])/i.test(raw)) throw new PathError('AMBIGUOUS_PATH', 'drive-relative path');
    if (!opts.cwd) throw new PathError('RELATIVE_WITHOUT_BASE', 'relative path without a base directory');
    raw = api.resolve(canonicalizeBase(opts.cwd, opts), raw);
  }
  let resolved = api.resolve(raw);
  if (win) {
    checkWinSegments(resolved, opts);
    if (/^\\\\/.test(resolved) && !opts.allowUnc) throw new PathError('UNC_PATH', 'UNC paths are not allowed');
  }
  resolved = realpathDeepest(resolved, { ...opts, platform });
  return resolved;
}

function canonicalizeBase(cwd, opts) {
  const api = pathApi(opts.platform || process.platform);
  if (!api.isAbsolute(cwd)) throw new PathError('RELATIVE_WITHOUT_BASE', 'base directory must be absolute');
  return cwd;
}

function stripWinPrefix(raw, opts) {
  let p = raw.replace(/\//g, '\\');
  if (/^\\\\[.?]\\/.test(p) || /^\\\?\?\\/.test(p)) {
    // \\?\C:\x (long path) and \\?\UNC\server\share are aliases of normal forms; everything else
    // (\\.\PhysicalDrive0, \\?\GLOBALROOT\Device\..., \\.\pipe\x, \??\x) is a device path.
    const rest = p.slice(4);
    if (p.startsWith('\\\\?\\') && /^[a-z]:\\/i.test(rest)) return rest;
    if (p.startsWith('\\\\?\\') && /^unc\\/i.test(rest)) {
      if (!opts.allowUnc) throw new PathError('UNC_PATH', 'UNC paths are not allowed');
      return `\\\\${rest.slice(4)}`;
    }
    throw new PathError('DEVICE_PATH', 'device namespace paths are not allowed');
  }
  return p;
}

function checkWinSegments(resolved, opts) {
  const api = path.win32;
  const root = api.parse(resolved).root;
  const body = resolved.slice(root.length);
  if (root.length > 3 && !/^\\\\/.test(root)) throw new PathError('INVALID_PATH', 'unexpected path root');
  for (const seg of body.split('\\').filter(Boolean)) {
    if (seg.includes(':')) throw new PathError('ALTERNATE_STREAM', 'alternate data streams are not allowed');
    if (/[<>"|?*\x00-\x1f]/.test(seg)) throw new PathError('INVALID_PATH', 'invalid character in path');
    if ((/[. ]$/.test(seg) && seg !== '.' && seg !== '..') || /^ /.test(seg)) throw new PathError('AMBIGUOUS_PATH', 'segment starts with a space or ends with a dot or space');
    const stem = seg.split('.')[0].trim().toLowerCase();
    if (RESERVED_WIN_NAMES.has(stem)) throw new PathError('DEVICE_PATH', `reserved device name: ${seg}`);
  }
  void opts;
}

/** Resolve the deepest existing ancestor with the native realpath and append the rest. */
function realpathDeepest(abs, opts) {
  const api = pathApi(opts.platform || process.platform);
  const real = opts.realpath || ((p) => fs.realpathSync.native(p));
  const exists = opts.exists || ((p) => { try { fs.lstatSync(p); return true; } catch { return false; } });
  const rest = [];
  let current = abs;
  for (let i = 0; i < 512; i++) {
    if (exists(current)) {
      let base;
      try { base = real(current); } catch (err) { throw new PathError('AMBIGUOUS_PATH', `cannot resolve ${err && err.code ? err.code : 'path'}`); }
      if ((opts.platform || process.platform) === 'win32') {
        base = base.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
        if (/^\\\\/.test(base) && !opts.allowUnc) throw new PathError('UNC_PATH', 'path resolves to a UNC share');
        for (const seg of rest) if (/~\d/.test(seg)) throw new PathError('AMBIGUOUS_PATH', 'short (8.3) name for a path that does not exist');
      }
      return rest.length ? api.join(base, ...rest.reverse()) : base;
    }
    const parent = api.dirname(current);
    if (parent === current) break;
    rest.push(api.basename(current));
    current = parent;
  }
  throw new PathError('AMBIGUOUS_PATH', 'no existing ancestor');
}

/** Case-folded comparison key (Windows is case-insensitive). */
function pathKey(canonical, platform = process.platform) {
  return platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/** True if `target` is `root` or inside it. Both must already be canonical. */
function isInside(root, target, platform = process.platform) {
  const api = pathApi(platform);
  const r = pathKey(root, platform);
  const t = pathKey(target, platform);
  if (r === t) return true;
  const rel = api.relative(r, t);
  return !!rel && !rel.startsWith('..') && !api.isAbsolute(rel);
}

/** Same as canonicalizePath but returns { ok, path } / { ok: false, code, reason } instead of throwing. */
function tryCanonicalize(input, opts = {}) {
  try { return { ok: true, path: canonicalizePath(input, opts) }; } catch (err) {
    return { ok: false, code: err.code || 'INVALID_PATH', reason: err.message };
  }
}

module.exports = { canonicalizePath, tryCanonicalize, isInside, pathKey, PathError, RESERVED_WIN_NAMES };
