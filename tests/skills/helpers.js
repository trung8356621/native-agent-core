'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FIXTURE_REPO = path.join(__dirname, 'fixtures', 'repo');
// Built at runtime so no token-shaped string is committed.
const FAKE_GITHUB_TOKEN = ['ghp', '_', 'Z'.repeat(20), '9'.repeat(16)].join('');

function tmp(prefix = 'nac-skill-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readTree(dir, base = dir, out = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) readTree(full, base, out);
    else out[path.relative(base, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n').split('{{FAKE_GITHUB_TOKEN}}').join(FAKE_GITHUB_TOKEN);
  }
  return out;
}

function fixtureFiles() {
  return readTree(FIXTURE_REPO);
}

function copyFixture(target = tmp('nac-local-')) {
  for (const [rel, content] of Object.entries(fixtureFiles())) {
    const full = path.join(target, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return target;
}

function blobSha(content) {
  const buf = Buffer.from(content, 'utf8');
  return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

function commitSha(files) {
  return crypto.createHash('sha1').update(JSON.stringify(Object.entries(files).sort())).digest('hex');
}

/**
 * In-memory GitHub for tests: commits, recursive trees and raw files. Records every call.
 * repo = { refs: { HEAD, main, ... }, commits: { sha: files } }
 */
function fakeGithub(repos, options = {}) {
  const calls = [];
  const res = (status, body, headers = {}) => new Response(body, { status, headers });
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, headers: { ...(init.headers || {}) }, redirect: init.redirect });
    if (init.signal && init.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (options.delayMs) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, options.delayMs);
        if (init.signal) init.signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
      });
    }
    if (options.offline) throw new TypeError('fetch failed');
    if (options.rateLimited) return res(403, '{"message":"API rate limit exceeded"}', { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1900000000' });
    const u = new URL(url);
    if (options.redirectTo && u.hostname === 'api.github.com') return res(302, '', { location: options.redirectTo });
    let m = /^\/repos\/([^/]+\/[^/]+)\/commits\/(.+)$/.exec(u.pathname);
    if (u.hostname === 'api.github.com' && m) {
      const repo = repos[m[1]];
      const ref = decodeURIComponent(m[2]);
      const sha = repo && (repo.refs[ref] || (repo.commits[ref] ? ref : null));
      return sha ? res(200, sha) : res(404, '{"message":"Not Found"}');
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/git\/trees\/([0-9a-f]{40})$/.exec(u.pathname);
    if (u.hostname === 'api.github.com' && m) {
      const repo = repos[m[1]];
      const files = repo && repo.commits[m[2]];
      if (!files) return res(404, '{}');
      const tree = Object.entries(files).map(([p, c]) => ({ path: p, mode: '100644', type: 'blob', sha: blobSha(c), size: Buffer.byteLength(c) }));
      for (const extra of options.extraTreeEntries || []) tree.push(extra);
      return res(200, JSON.stringify({ sha: m[2], tree, truncated: !!options.truncated }));
    }
    m = /^\/([^/]+\/[^/]+)\/([0-9a-f]{40})\/(.+)$/.exec(u.pathname);
    if (u.hostname === 'raw.githubusercontent.com' && m) {
      const files = repos[m[1]] && repos[m[1]].commits[m[2]];
      const p = m[3].split('/').map(decodeURIComponent).join('/');
      if (!files || files[p] == null) return res(404, 'not found');
      if (options.corrupt && options.corrupt === p) return res(200, `${files[p]} tampered`);
      return res(200, files[p]);
    }
    return res(404, 'unknown endpoint');
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function fixtureRepo(extraFiles = {}) {
  const files = { ...fixtureFiles(), ...extraFiles };
  const sha = commitSha(files);
  return { files, sha, repo: { refs: { HEAD: sha, main: sha }, commits: { [sha]: files } } };
}

const HOST_CAPABILITIES = [
  { id: 'article.read', description: 'Read the article draft and metadata', permissions: ['read'], satisfies: ['filesystem:filesystem.read'] },
  { id: 'browser.read', description: 'Fetch a public page and return rendered HTML', permissions: ['read'], satisfies: ['network:network.fetch'] },
  { id: 'analytics.traffic.read', description: 'Read analytics traffic data', permissions: ['read'] },
  { id: 'article.publish', description: 'Publish an article to the site', permissions: ['write'] },
];

/**
 * Provider security double for fake providers: private job dirs with cleanup and a controllable
 * verification result. `state` lets a test simulate provider state changes after a turn.
 */
function fakeSecurity({ verified = true, problems = ['fake verification failure'], state = null, isKnownTool = null } = {}) {
  const { genericMapper } = require('../../src/security/operations');
  const jobs = [];
  return {
    jobs,
    enforcement: 'cooperative-provider-permission',
    profiles: ['skill-porting', 'restricted'],
    testedVersions: ['fake'],
    mapper: genericMapper,
    isKnownTool: isKnownTool || (() => true),
    restriction: () => null,
    limitations: ['test double'],
    async prepareJob({ profile, workspace }) {
      const root = tmp('nac-job-');
      const cwd = profile === 'restricted' && workspace ? workspace : path.join(root, 'workspace');
      fs.mkdirSync(cwd, { recursive: true });
      const job = {
        id: path.basename(root), root, cwd, profile, privateWorkspace: cwd.startsWith(root), cleaned: false,
        runtime: null,
        async verify() { return { verified, version: 'fake', agents: 1, checkedAt: new Date().toISOString(), problems: verified ? [] : problems }; },
        async inspectState() { return state ? state() : { verified: true, status: 'clean', problems: [] }; },
        async cleanup() { fs.rmSync(root, { recursive: true, force: true }); job.cleaned = true; return { removed: true, root }; },
      };
      jobs.push(job);
      return job;
    },
  };
}

module.exports = { FIXTURE_REPO, FAKE_GITHUB_TOKEN, tmp, fixtureFiles, copyFixture, blobSha, commitSha, fakeGithub, fixtureRepo, HOST_CAPABILITIES, fakeSecurity };
