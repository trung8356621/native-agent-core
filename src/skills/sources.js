'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { skillError, isSkillError } = require('./errors');
const {
  sha256, hashJson, safeRelativePath, isInside, linkedSignal, mapLimit, throwIfAborted, nowIso, redactSecrets,
} = require('./util');
const { detectLicense, extractAuthors } = require('./license');

const SNAPSHOT_SCHEMA = 'native-agent-core/source-snapshot@1';

const DEFAULT_LIMITS = Object.freeze({
  maxFiles: 2000,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 20 * 1024 * 1024,
  requestTimeoutMs: 30000,
  totalTimeoutMs: 180000,
  maxRedirects: 3,
  concurrency: 6,
});

const DEFAULT_EXCLUDE = Object.freeze([
  '.git/', 'node_modules/', '.github/', '__pycache__/', '.venv/', 'venv/', 'dist/', 'build/', 'coverage/',
  'screenshots/', '.devcontainer/',
]);

const ALLOWED_HOSTS = Object.freeze(['api.github.com', 'raw.githubusercontent.com']);

const TEXT_EXT = new Set(['.md', '.markdown', '.mdx', '.txt', '.yml', '.yaml', '.json', '.jsonc', '.toml', '.csv', '.html', '.htm', '.xml', '.cff', '.tmpl', '.lock', '.ini', '.cfg']);
const SCRIPT_EXT = new Set(['.py', '.sh', '.bash', '.zsh', '.ps1', '.psm1', '.bat', '.cmd', '.js', '.cjs', '.mjs', '.ts', '.rb', '.pl', '.php', '.go', '.rs', '.java', '.kt', '.lua', '.r']);
const PROVENANCE_NAMES = /^(license|licence|copying|notice|authors|contributors|citation)(\.[a-z0-9]+)?$/i;

/** File category used for download policy and later classification. */
function fileCategory(relPath) {
  const base = path.posix.basename(relPath);
  const ext = path.posix.extname(base).toLowerCase();
  if (PROVENANCE_NAMES.test(base) && !SCRIPT_EXT.has(ext)) return 'text';
  if (base.toLowerCase() === 'citation.cff') return 'text';
  if (SCRIPT_EXT.has(ext)) return 'script';
  if (!ext && /(^|\/)(scripts?|bin|hooks)\//.test(relPath)) return 'script';
  if (TEXT_EXT.has(ext)) return 'text';
  return 'binary';
}

function gitBlobSha(buffer) {
  return crypto.createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex');
}

/**
 * Parse a GitHub source reference. Accepts `owner/repo`, `github:owner/repo#ref`,
 * `https://github.com/owner/repo(.git)` and `https://github.com/owner/repo/tree/<ref>/<path>`.
 * Credentials embedded in URLs are dropped and never returned.
 */
function parseGithubSource(input) {
  const options = typeof input === 'string' ? { repository: input } : { ...(input || {}) };
  let repo = String(options.repository || options.repo || options.url || '').trim();
  let ref = options.ref || options.commit || options.tag || options.branch || null;
  let scope = options.path || null;
  if (!repo) throw skillError('SOURCE_INVALID', 'GitHub repository is required.');
  repo = repo.replace(/^git\+/, '');
  let m = /^github:([^#]+)(?:#(.+))?$/.exec(repo);
  if (m) { repo = m[1]; if (!ref && m[2]) ref = m[2]; }
  m = /^https?:\/\/(?:[^@/]+@)?(?:www\.)?github\.com\/([^/]+)\/([^/#?]+?)(?:\.git)?(?:\/(tree|blob)\/([^/]+)(?:\/(.*))?)?\/?(?:[?#].*)?$/i.exec(repo);
  if (m) {
    repo = `${m[1]}/${m[2]}`;
    if (!ref && m[4]) ref = decodeURIComponent(m[4]);
    if (!scope && m[5]) scope = decodeURIComponent(m[5]);
    if (m[3] === 'blob' && scope && !/\.md$/i.test(scope)) scope = path.posix.dirname(scope);
  } else if (/^[a-z]+:\/\//i.test(repo)) {
    throw skillError('SOURCE_INVALID', 'Only github.com repositories are supported by importGithub().');
  }
  m = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/.exec(repo.replace(/\.git$/, ''));
  if (!m || m[2] === '.' || m[2] === '..') throw skillError('SOURCE_INVALID', `Invalid GitHub repository: ${redactSecrets(repo)}`);
  if (ref != null) {
    ref = String(ref).trim();
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(ref) || ref.includes('..') || ref.startsWith('/') || ref.endsWith('/')) {
      throw skillError('SOURCE_INVALID', 'Invalid git ref.');
    }
  }
  const paths = [];
  for (const p of [].concat(options.paths || [], scope ? [scope] : [])) {
    const normalized = safeRelativePath(p, { allowEmpty: true });
    if (!paths.includes(normalized)) paths.push(normalized);
  }
  return {
    owner: m[1],
    repo: m[2],
    repository: `${m[1]}/${m[2]}`,
    url: `https://github.com/${m[1]}/${m[2]}`,
    ref: ref || null,
    paths: !paths.length || paths.includes('') ? [''] : paths,
  };
}

function inScope(relPath, paths) {
  return paths.some((scope) => scope === '' || relPath === scope || relPath.startsWith(`${scope}/`));
}

function excluded(relPath, exclude) {
  const lower = relPath.toLowerCase();
  return exclude.some((pattern) => {
    const p = pattern.toLowerCase();
    if (p.endsWith('/')) return lower.startsWith(p) || lower.includes(`/${p}`);
    return lower === p || lower.endsWith(`/${p}`);
  });
}

/** Provenance files that may be read outside the selected scope: root and ancestor LICENSE/NOTICE/AUTHORS. */
function provenanceCandidates(relPath, paths) {
  const base = path.posix.basename(relPath);
  if (!PROVENANCE_NAMES.test(base)) return false;
  const dir = path.posix.dirname(relPath) === '.' ? '' : path.posix.dirname(relPath);
  return paths.some((scope) => scope === '' || dir === '' || scope === dir || scope.startsWith(`${dir}/`));
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function readLimited(res, maxBytes) {
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared && declared > maxBytes) throw skillError('SOURCE_TOO_LARGE', `Response exceeds ${maxBytes} bytes.`);
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw skillError('SOURCE_TOO_LARGE', `Response exceeds ${maxBytes} bytes.`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw skillError('SOURCE_TOO_LARGE', `Response exceeds ${maxBytes} bytes.`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function createGithubClient({ fetchImpl = globalThis.fetch, auth = null, limits = DEFAULT_LIMITS, signal = null } = {}) {
  if (typeof fetchImpl !== 'function') throw skillError('NETWORK_ERROR', 'No fetch implementation is available.');
  let requests = 0;

  async function request(url, { accept = 'application/vnd.github+json', maxBytes = limits.maxFileBytes, repository = null } = {}) {
    let current = new URL(url);
    for (let hop = 0; hop <= limits.maxRedirects; hop++) {
      if (current.protocol !== 'https:' || !ALLOWED_HOSTS.includes(current.hostname)) {
        throw skillError('REDIRECT_BLOCKED', `Host is not allowed: ${current.hostname}`);
      }
      throwIfAborted(signal);
      const headers = { accept, 'user-agent': 'native-agent-core-skill-importer', 'x-github-api-version': '2022-11-28' };
      if (auth && typeof auth.getHeaders === 'function') {
        const extra = await auth.getHeaders({ url: current.toString(), host: current.hostname, repository });
        for (const [k, v] of Object.entries(extra || {})) if (typeof v === 'string') headers[k.toLowerCase()] = v;
      }
      const linked = linkedSignal(signal, limits.requestTimeoutMs);
      let res;
      requests++;
      try {
        res = await fetchImpl(current.toString(), { method: 'GET', headers, redirect: 'manual', signal: linked.signal });
      } catch (err) {
        linked.dispose();
        if (signal && signal.aborted) throw skillError('CANCELLED', 'Import cancelled.');
        if (linked.timedOut()) throw skillError('TIMEOUT', `Request timed out after ${limits.requestTimeoutMs} ms.`);
        throw skillError('NETWORK_ERROR', redactSecrets(`Network error: ${err && err.message ? err.message : err}`));
      }
      try {
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          const location = res.headers.get('location');
          if (!location) throw skillError('REDIRECT_BLOCKED', 'Redirect without location.');
          current = new URL(location, current);
          continue;
        }
        if (res.status === 404) throw skillError('SOURCE_NOT_FOUND', 'Repository, ref or path was not found (or is private).');
        if (res.status === 401) throw skillError('AUTH_REQUIRED', 'GitHub rejected the request. Provide an auth adapter for private sources.');
        if (res.status === 403 || res.status === 429) {
          const remaining = res.headers.get('x-ratelimit-remaining');
          const reset = Number(res.headers.get('x-ratelimit-reset') || 0);
          const retryAfter = Number(res.headers.get('retry-after') || 0);
          if (res.status === 429 || remaining === '0' || retryAfter) {
            throw skillError('RATE_LIMITED', 'GitHub rate limit reached. Retry later or provide an auth adapter.', {
              resetAt: reset ? new Date(reset * 1000).toISOString() : null,
              retryAfterSeconds: retryAfter || null,
            });
          }
          throw skillError('AUTH_REQUIRED', 'GitHub denied access to this source.');
        }
        if (res.status >= 500) throw skillError('NETWORK_ERROR', `GitHub returned HTTP ${res.status}.`);
        if (res.status < 200 || res.status >= 300) throw skillError('NETWORK_ERROR', `Unexpected HTTP ${res.status}.`);
        return await readLimited(res, maxBytes);
      } catch (err) {
        if (isSkillError(err)) throw err;
        if (signal && signal.aborted) throw skillError('CANCELLED', 'Import cancelled.');
        if (linked.timedOut()) throw skillError('TIMEOUT', `Request timed out after ${limits.requestTimeoutMs} ms.`);
        throw skillError('NETWORK_ERROR', redactSecrets(String(err && err.message ? err.message : err)));
      } finally {
        linked.dispose();
      }
    }
    throw skillError('REDIRECT_BLOCKED', 'Too many redirects.');
  }

  return {
    get requestCount() { return requests; },
    async resolveCommit(src) {
      const ref = src.ref || 'HEAD';
      const body = await request(`https://api.github.com/repos/${src.owner}/${src.repo}/commits/${encodeURIComponent(ref)}`, {
        accept: 'application/vnd.github.sha', maxBytes: 4096, repository: src.repository,
      });
      const sha = body.toString('utf8').trim();
      if (!/^[0-9a-f]{40}$/.test(sha)) throw skillError('NETWORK_ERROR', 'GitHub did not return a commit SHA.');
      return sha;
    },
    async tree(src, commitSha) {
      const body = await request(`https://api.github.com/repos/${src.owner}/${src.repo}/git/trees/${commitSha}?recursive=1`, {
        maxBytes: 32 * 1024 * 1024, repository: src.repository,
      });
      let json;
      try { json = JSON.parse(body.toString('utf8')); } catch { throw skillError('NETWORK_ERROR', 'GitHub returned an invalid tree.'); }
      if (!json || !Array.isArray(json.tree)) throw skillError('NETWORK_ERROR', 'GitHub returned an invalid tree.');
      if (json.truncated) throw skillError('SOURCE_TOO_LARGE', 'Repository tree is too large for one listing. Import a narrower path.');
      return json.tree;
    },
    async file(src, commitSha, relPath, maxBytes) {
      const encoded = relPath.split('/').map(encodeURIComponent).join('/');
      return request(`https://raw.githubusercontent.com/${src.owner}/${src.repo}/${commitSha}/${encoded}`, {
        accept: 'application/octet-stream', maxBytes, repository: src.repository,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

function finalizeSnapshot(base, files, contents, { now, warnings, skipped }) {
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifestHash = hashJson(files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256, blobSha: f.blobSha })));
  const licenseFiles = files.filter((f) => PROVENANCE_NAMES.test(path.posix.basename(f.path)) && contents[f.path] != null);
  const license = detectLicense(licenseFiles.map((f) => ({ path: f.path, text: contents[f.path] })), base.paths);
  const authors = extractAuthors(licenseFiles.map((f) => ({ path: f.path, text: contents[f.path] })));
  const id = `snap_${hashJson({ kind: base.kind, repository: base.repository, location: base.locationKey || null, commitSha: base.commitSha, paths: base.paths, manifestHash }).slice(0, 24)}`;
  const snapshot = {
    schema: SNAPSHOT_SCHEMA,
    id,
    kind: base.kind,
    repository: base.repository || null,
    url: base.url || null,
    ref: base.ref || null,
    commitSha: base.commitSha || null,
    paths: base.paths,
    location: base.location || null,
    manifestHash,
    license,
    authors,
    importedAt: nowIso(now),
    limits: base.limits,
    files,
    contents,
    warnings,
    skipped,
  };
  delete snapshot.locationKey;
  return snapshot;
}

/**
 * Import a public (or host-authenticated) GitHub repository as an immutable snapshot.
 * Nothing is cloned or executed. Scripts are listed with their git blob hash but not downloaded
 * unless `includeScripts` is true, and even then they are stored as inert text.
 */
async function importGithub(options = {}) {
  const src = parseGithubSource(options);
  const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
  const exclude = [...DEFAULT_EXCLUDE, ...(options.exclude || [])];
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const overall = linkedSignal(options.signal || null, limits.totalTimeoutMs);
  const client = createGithubClient({ fetchImpl: options.fetchImpl || globalThis.fetch, auth: options.auth || null, limits, signal: overall.signal });
  try {
    onProgress({ stage: 'resolve', repository: src.repository, ref: src.ref || 'HEAD' });
    const commitSha = /^[0-9a-f]{40}$/.test(src.ref || '') ? src.ref : await client.resolveCommit(src);
    onProgress({ stage: 'tree', commitSha });
    const tree = await client.tree(src, commitSha);
    const warnings = [];
    const skipped = [];
    const selected = [];
    const provenance = [];
    for (const entry of tree) {
      if (!entry || typeof entry.path !== 'string') continue;
      let rel;
      try { rel = safeRelativePath(entry.path); } catch { skipped.push({ path: String(entry.path).slice(0, 200), reason: 'unsafe_path' }); continue; }
      if (entry.type === 'commit') { if (inScope(rel, src.paths)) skipped.push({ path: rel, reason: 'submodule' }); continue; }
      if (entry.type !== 'blob') continue;
      if (entry.mode === '120000') { if (inScope(rel, src.paths)) skipped.push({ path: rel, reason: 'symlink' }); continue; }
      if (inScope(rel, src.paths)) {
        if (excluded(rel, exclude)) continue;
        selected.push({ path: rel, size: Number(entry.size) || 0, blobSha: entry.sha || null });
      } else if (provenanceCandidates(rel, src.paths)) {
        provenance.push({ path: rel, size: Number(entry.size) || 0, blobSha: entry.sha || null, outsideScope: true });
      }
    }
    if (!selected.length) throw skillError('SOURCE_NOT_FOUND', 'No files found in the selected path.');
    if (selected.length > limits.maxFiles) {
      throw skillError('SOURCE_TOO_MANY_FILES', `Source has ${selected.length} files; the limit is ${limits.maxFiles}. Import a narrower path.`, { files: selected.length, limit: limits.maxFiles });
    }
    const all = [...selected, ...provenance];
    const toDownload = [];
    let plannedBytes = 0;
    for (const f of all) {
      const category = fileCategory(f.path);
      f.category = category;
      if (category === 'binary') continue;
      if (category === 'script' && !options.includeScripts) continue;
      if (f.size > limits.maxFileBytes) { skipped.push({ path: f.path, reason: 'file_too_large', size: f.size }); continue; }
      plannedBytes += f.size;
      toDownload.push(f);
    }
    if (plannedBytes > limits.maxTotalBytes) {
      throw skillError('SOURCE_TOO_LARGE', `Source text totals ${plannedBytes} bytes; the limit is ${limits.maxTotalBytes}.`, { bytes: plannedBytes, limit: limits.maxTotalBytes });
    }
    const contents = {};
    let done = 0;
    await mapLimit(toDownload, limits.concurrency, async (f) => {
      const buf = await client.file(src, commitSha, f.path, limits.maxFileBytes);
      const blob = gitBlobSha(buf);
      if (f.blobSha && blob !== f.blobSha) throw skillError('NETWORK_ERROR', `Integrity check failed for ${f.path}.`);
      f.sha256 = sha256(buf);
      f.blobSha = blob;
      f.size = buf.length;
      const text = decodeText(buf);
      if (text == null) { f.category = 'binary'; skipped.push({ path: f.path, reason: 'not_utf8_text' }); }
      else { contents[f.path] = text; f.contentIncluded = true; }
      done++;
      onProgress({ stage: 'download', done, total: toDownload.length, path: f.path });
    }, overall.signal);
    const files = all.map((f) => ({
      path: f.path,
      size: f.size,
      sha256: f.sha256 || null,
      blobSha: f.blobSha || null,
      category: f.category,
      contentIncluded: !!f.contentIncluded,
      outsideScope: !!f.outsideScope,
    }));
    if (files.some((f) => f.category === 'script')) warnings.push({ code: 'scripts_not_executed', message: 'Upstream scripts were listed but never executed.' });
    return finalizeSnapshot({
      kind: 'github', repository: src.repository, url: src.url, ref: src.ref || 'HEAD', commitSha, paths: src.paths, limits: publicLimits(limits),
    }, files, contents, { now: options.now, warnings, skipped });
  } catch (err) {
    if (overall.timedOut() && !(err && err.code === 'TIMEOUT')) throw skillError('TIMEOUT', `Import exceeded ${limits.totalTimeoutMs} ms.`);
    throw err;
  } finally {
    overall.dispose();
  }
}

function decodeText(buf) {
  if (buf.includes(0)) return null;
  const text = buf.toString('utf8');
  if (text.includes('�') && !Buffer.from(text, 'utf8').equals(buf)) return null;
  return text.replace(/^﻿/, '');
}

function publicLimits(limits) {
  const { maxFiles, maxFileBytes, maxTotalBytes } = limits;
  return { maxFiles, maxFileBytes, maxTotalBytes };
}

/**
 * Import a local skill folder or a single SKILL.md. Symlinks are skipped; nothing outside the
 * chosen root is read. The same limits as GitHub imports apply.
 */
async function importLocal(options = {}) {
  const input = typeof options === 'string' ? { path: options } : options;
  const limits = { ...DEFAULT_LIMITS, ...(input.limits || {}) };
  const exclude = [...DEFAULT_EXCLUDE, ...(input.exclude || [])];
  if (!input.path) throw skillError('SOURCE_INVALID', 'Local path is required.');
  const target = path.resolve(String(input.path));
  let stat;
  try { stat = fs.lstatSync(target); } catch { throw skillError('SOURCE_NOT_FOUND', 'Local source was not found.'); }
  if (stat.isSymbolicLink()) throw skillError('PATH_UNSAFE', 'Local source root must not be a symlink.');
  const single = stat.isFile();
  if (single && !/\.md$/i.test(target)) throw skillError('SOURCE_INVALID', 'A single-file source must be a Markdown SKILL.md file.');
  const root = single ? path.dirname(target) : target;
  const realRoot = fs.realpathSync(root);
  const warnings = [];
  const skipped = [];
  const entries = [];
  const walk = (dir, depth) => {
    throwIfAborted(input.signal);
    if (depth > 32) { skipped.push({ path: path.relative(root, dir).split(path.sep).join('/'), reason: 'too_deep' }); return; }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (excluded(rel + (entry.isDirectory() ? '/' : ''), exclude)) continue;
      if (entry.isSymbolicLink()) { skipped.push({ path: rel, reason: 'symlink' }); continue; }
      if (entry.isDirectory()) { walk(full, depth + 1); continue; }
      if (!entry.isFile()) continue;
      entries.push({ full, rel });
      if (entries.length > limits.maxFiles) throw skillError('SOURCE_TOO_MANY_FILES', `Source has more than ${limits.maxFiles} files.`);
    }
  };
  if (single) entries.push({ full: target, rel: path.basename(target) });
  else walk(root, 0);
  if (!entries.length) throw skillError('SOURCE_NOT_FOUND', 'No files found in the local source.');
  const files = [];
  const contents = {};
  let totalBytes = 0;
  for (const { full, rel } of entries) {
    const safeRel = safeRelativePath(rel);
    const real = fs.realpathSync(full);
    if (!isInside(realRoot, real)) { skipped.push({ path: safeRel, reason: 'outside_root' }); continue; }
    const size = fs.statSync(full).size;
    const category = fileCategory(safeRel);
    const record = { path: safeRel, size, sha256: null, blobSha: null, category, contentIncluded: false, outsideScope: false };
    if (size > limits.maxFileBytes) { skipped.push({ path: safeRel, reason: 'file_too_large', size }); files.push(record); continue; }
    const buf = fs.readFileSync(full);
    record.sha256 = sha256(buf);
    record.blobSha = gitBlobSha(buf);
    if (category === 'text' || (category === 'script' && input.includeScripts)) {
      totalBytes += buf.length;
      if (totalBytes > limits.maxTotalBytes) throw skillError('SOURCE_TOO_LARGE', `Source text exceeds ${limits.maxTotalBytes} bytes.`);
      const text = decodeText(buf);
      if (text == null) { record.category = 'binary'; skipped.push({ path: safeRel, reason: 'not_utf8_text' }); }
      else { contents[safeRel] = text; record.contentIncluded = true; }
    }
    files.push(record);
  }
  if (files.some((f) => f.category === 'script')) warnings.push({ code: 'scripts_not_executed', message: 'Local scripts were listed but never executed.' });
  return finalizeSnapshot({
    kind: 'local',
    repository: null,
    url: null,
    ref: null,
    commitSha: null,
    paths: [''],
    location: { root: realRoot, single: single ? path.basename(target) : null },
    locationKey: realRoot,
    limits: publicLimits(limits),
  }, files, contents, { now: input.now, warnings, skipped });
}

/** Summary safe to show in a UI or send to a model: no file contents and no local absolute paths. */
function describeSnapshot(snapshot) {
  return {
    id: snapshot.id,
    kind: snapshot.kind,
    repository: snapshot.repository,
    ref: snapshot.ref,
    commitSha: snapshot.commitSha,
    paths: snapshot.paths,
    manifestHash: snapshot.manifestHash,
    license: snapshot.license,
    authors: snapshot.authors,
    importedAt: snapshot.importedAt,
    fileCount: snapshot.files.length,
    textFileCount: snapshot.files.filter((f) => f.contentIncluded).length,
    warnings: snapshot.warnings,
    skipped: snapshot.skipped,
  };
}

module.exports = {
  SNAPSHOT_SCHEMA,
  DEFAULT_LIMITS,
  DEFAULT_EXCLUDE,
  ALLOWED_HOSTS,
  parseGithubSource,
  createGithubClient,
  importGithub,
  importLocal,
  describeSnapshot,
  fileCategory,
  gitBlobSha,
  inScope,
};
