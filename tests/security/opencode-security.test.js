'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const oc = require('../../src/providers/opencode-security');

const DEFAULT_BUILD_RULES = [
  { action: '*', resource: '*', effect: 'allow' },
  { action: 'read', resource: '*.env', effect: 'ask' },
  { action: 'read', resource: '*.env.example', effect: 'allow' },
  { action: 'question', resource: '*', effect: 'allow' },
];
/** What OpenCode 2.5.1 resolves with the mandatory config appended (observed in the canary). */
const GATED_RULES = [
  ...DEFAULT_BUILD_RULES,
  { action: '*', resource: '*', effect: 'ask' },
  { action: 'execute', resource: '*', effect: 'deny' },
  { action: 'automation_*', resource: '*', effect: 'deny' },
  { action: 'opencode_*', resource: '*', effect: 'deny' },
  { action: 'classify', resource: '*', effect: 'deny' },
  { action: 'generate_*', resource: '*', effect: 'deny' },
  { action: 'browser', resource: '*', effect: 'deny' },
];

function jobsBase() { return fs.mkdtempSync(path.join(os.tmpdir(), 'nac-ocjobs-')); }

function fakeCli({ version = 'opencode v2.5.1', agents = [{ id: 'build', permissions: GATED_RULES }, { id: 'general', permissions: GATED_RULES }], sources = null, fail = {} } = {}) {
  const calls = [];
  const run = async ({ args, env, cwd }) => {
    calls.push({ args: args.join(' '), env, cwd });
    const key = args.includes('--version') ? 'version' : args.includes('config') ? 'config' : 'agents';
    if (fail[key]) return { ok: false, error: fail[key] };
    if (key === 'version') return { ok: true, stdout: version };
    if (key === 'config') {
      const cfgFile = path.join(env.XDG_CONFIG_HOME, 'opencode', 'opencode.json');
      return { ok: true, stdout: JSON.stringify(sources ? sources(cfgFile) : [{ type: 'directory', path: path.dirname(cfgFile) }, { type: 'document', path: cfgFile, info: { $schema: 'x', permissions: [] } }]) };
    }
    return { ok: true, stdout: typeof agents === 'string' ? agents : JSON.stringify(agents) };
  };
  return { run, calls };
}

test('mandatory config is the tested ask gate (wildcard ask plus name-level denies, never "*": "deny")', () => {
  assert.deepEqual(oc.MANDATORY_PERMISSION, { '*': 'ask', execute: 'deny', 'automation_*': 'deny', 'opencode_*': 'deny', classify: 'deny', 'generate_*': 'deny' });
  assert.deepEqual(oc.TESTED_VERSIONS, ['2.5.1']);
});

test('rule evaluation: default allow fails, gated rules pass, a later allow or a missing deny fails', () => {
  assert.equal(oc.evaluateAgents([{ id: 'build', permissions: DEFAULT_BUILD_RULES }]).verified, false);
  assert.equal(oc.evaluateAgents([{ id: 'build', permissions: GATED_RULES }]).verified, true, JSON.stringify(oc.evaluateAgents([{ id: 'build', permissions: GATED_RULES }]).problems));
  const reopened = [...GATED_RULES, { action: 'shell', resource: '*', effect: 'allow' }];
  const r = oc.evaluateAgents([{ id: 'build', permissions: GATED_RULES }, { id: 'general', permissions: reopened }]);
  assert.equal(r.verified, false);
  assert.ok(r.problems.some((p) => p.startsWith('general: shell')));
  assert.equal(oc.evaluateAgents([{ id: 'b', permissions: [...GATED_RULES, { action: 'brand_new_tool', resource: '*', effect: 'allow' }] }]).verified, false, 'a tool named by a rule is checked');
  assert.equal(oc.evaluateAgents([{ id: 'b', permissions: GATED_RULES.filter((x) => x.action !== 'execute') }]).verified, false);
  assert.equal(oc.evaluateAgents([{ id: 'b', permissions: [...GATED_RULES, { action: 'automation_create', resource: '*', effect: 'ask' }] }]).verified, false, 'automation must be denied, not asked');
  assert.equal(oc.evaluateAgents([]).verified, false);
  assert.equal(oc.evaluateAgents([{ id: 'build' }]).verified, false);
  assert.equal(oc.parseJsonArray('not json'), null);
});

test('private job: private HOME/XDG/TEMP, allowlisted env, standalone ACP, mandatory config, never the user config', () => {
  const base = jobsBase();
  const userEnv = { PATH: '/usr/bin', HOME: '/home/real', USERPROFILE: 'C:\\Users\\real', OPENAI_API_KEY: 'sk-test', OPENCODE_CONFIG: '/home/real/x.json', OPENCODE_CONFIG_DIR: '/home/real/.oc', GITHUB_TOKEN: 'ghp_x', HTTPS_PROXY: 'http://proxy:8080', SystemRoot: 'C:\\Windows' };
  const job = oc.createOpenCodeJob({ binary: 'opencode', profile: 'skill-porting', baseDir: base, sourceEnv: userEnv });
  try {
    assert.deepEqual(job.runtime.args, ['--standalone', 'acp']);
    assert.ok(job.root.startsWith(path.resolve(base)));
    assert.ok(job.cwd.startsWith(job.root), 'porting workspace is private');
    for (const k of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'TEMP', 'TMP', 'TMPDIR']) {
      assert.ok(job.env[k].startsWith(job.root), `${k} is private`);
    }
    for (const k of ['OPENAI_API_KEY', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'GITHUB_TOKEN']) assert.equal(job.env[k], undefined, `${k} is dropped`);
    assert.equal(job.env.HTTPS_PROXY, 'http://proxy:8080');
    assert.equal(job.env.SystemRoot, 'C:\\Windows');
    const cfg = JSON.parse(fs.readFileSync(job.configFile, 'utf8'));
    assert.deepEqual(cfg.permission, oc.MANDATORY_PERMISSION);
    assert.ok(job.configFile.startsWith(job.env.XDG_CONFIG_HOME));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('verification passes for the gated config and fails closed on every doubt', async () => {
  const base = jobsBase();
  const verify = async (cli, extra = {}) => {
    const job = oc.createOpenCodeJob({ binary: 'opencode', profile: 'skill-porting', baseDir: base, run: cli.run, listDir: () => [], openDatabase: () => null, ...extra });
    const r = await job.verify();
    await job.cleanup();
    return r;
  };
  const good = fakeCli();
  const ok = await verify(good);
  assert.equal(ok.verified, true, JSON.stringify(ok.problems));
  assert.equal(ok.version, '2.5.1');
  assert.ok(good.calls.some((c) => c.args === '--standalone debug agents') && good.calls.some((c) => c.args === '--standalone debug config'));
  assert.ok(good.calls.every((c) => c.env.HOME && c.env.XDG_CONFIG_HOME && c.env.HOME.includes('job-')), 'verification uses the private env');

  assert.equal((await verify(fakeCli({ version: 'opencode v2.6.0' }))).verified, false, 'untested version');
  assert.equal((await verify(fakeCli({ fail: { version: 'ENOENT' } }))).verified, false);
  assert.equal((await verify(fakeCli({ fail: { config: 'EPERM' } }))).verified, false);
  assert.equal((await verify(fakeCli({ fail: { agents: 'ETIMEDOUT' } }))).verified, false);
  assert.equal((await verify(fakeCli({ agents: 'oops' }))).verified, false);
  assert.equal((await verify(fakeCli({ agents: [{ id: 'build', permissions: DEFAULT_BUILD_RULES }] }))).verified, false, 'mandatory config not effective');
  assert.equal((await verify(fakeCli({ sources: () => [] }))).verified, false, 'mandatory config not loaded');
  assert.equal((await verify(fakeCli({ sources: (f) => [{ type: 'document', path: f, info: {} }, { type: 'document', path: '/proj/opencode.json', info: { mcp: {} } }] }))).verified, false, 'MCP server in config');
  assert.equal((await verify(fakeCli({ sources: (f) => [{ type: 'document', path: f, info: {} }, { type: 'document', path: '/proj/opencode.json', info: { permissions: [{ action: '*', resource: '*', effect: 'allow' }] } }] }))).verified, false, 'project config with permission rules');
  assert.equal((await verify(fakeCli({ sources: (f) => [{ type: 'document', path: f, info: { plugin: ['x'] } }] }))).verified, false, 'plugin key');
  const withPlugin = fakeCli({ sources: (f) => [{ type: 'directory', path: '/proj/.opencode' }, { type: 'document', path: f, info: {} }] });
  assert.equal((await verify(withPlugin, { listDir: (d) => (/plugins?$/.test(d) ? ['status.js'] : []) })).verified, false, 'inherited plugin');
  assert.equal((await verify(fakeCli(), { binary: null })).verified, false);
  assert.equal((await verify({ run: async () => { throw new Error('boom'); } })).verified, false);
  fs.rmSync(base, { recursive: true, force: true });
});

test('saved provider permissions and created automations are detected in the private database', async () => {
  const base = jobsBase();
  const counts = { permission: 1, automation: 0, job: 0 };
  const job = oc.createOpenCodeJob({ binary: 'opencode', profile: 'skill-porting', baseDir: base, run: fakeCli().run, listDir: () => [], openDatabase: () => ({ count: (t) => counts[t], close() {} }) });
  fs.writeFileSync(path.join(job.dataDir, 'opencode.db'), '');
  const before = await job.verify();
  assert.equal(before.verified, false, 'a saved permission fails verification');
  counts.permission = 0;
  counts.automation = 1;
  const after = await job.inspectState();
  assert.equal(after.verified, false);
  assert.match(after.problems[0], /automation/);
  const noSqlite = oc.createOpenCodeJob({ binary: 'opencode', profile: 'skill-porting', baseDir: base, openDatabase: () => null });
  fs.writeFileSync(path.join(noSqlite.dataDir, 'opencode.db'), '');
  assert.equal((await noSqlite.inspectState()).verified, null, 'not verifiable is reported, not treated as clean');
  await job.cleanup();
  await noSqlite.cleanup();
  fs.rmSync(base, { recursive: true, force: true });
});

test('real node:sqlite inspection of a provider database (when available)', async (t) => {
  let sqlite;
  try { sqlite = require('node:sqlite'); } catch { t.skip('node:sqlite not available'); return; }
  const base = jobsBase();
  const job = oc.createOpenCodeJob({ binary: 'opencode', profile: 'skill-porting', baseDir: base });
  const db = new sqlite.DatabaseSync(path.join(job.dataDir, 'opencode.db'));
  db.exec('CREATE TABLE permission (id TEXT); CREATE TABLE automation (id TEXT);');
  db.close();
  assert.equal((await job.inspectState()).verified, true);
  const db2 = new sqlite.DatabaseSync(path.join(job.dataDir, 'opencode.db'));
  db2.exec("INSERT INTO permission VALUES ('read-*')");
  db2.close();
  const state = await job.inspectState();
  assert.equal(state.verified, false);
  assert.equal(state.counts.permission, 1);
  assert.equal((await job.cleanup()).removed, true);
  assert.equal(fs.existsSync(job.root), false);
  fs.rmSync(base, { recursive: true, force: true });
});

test('restriction and inventory: tools that never ask are refused; one-time rejection must be possible', () => {
  for (const name of ['execute', 'automation_create', 'opencode_session_rename', 'classify', 'generate_image']) {
    assert.ok(oc.restriction({ toolName: name, optionKinds: ['allow_once', 'reject_once'] }), name);
    assert.equal(oc.isKnownTool(name), false);
  }
  assert.equal(oc.restriction({ toolName: 'read', optionKinds: ['allow_once', 'reject_once'] }), null);
  assert.ok(oc.restriction({ toolName: 'read', optionKinds: ['allow_always', 'reject_always'] }), 'no reject_once offered');
  assert.equal(oc.isKnownTool('read'), true);
  assert.equal(oc.isKnownTool('brand_new_tool'), false);
});

test('stale job directories are swept, fresh ones are kept', () => {
  const base = jobsBase();
  const old = oc.createOpenCodeJob({ binary: 'opencode', profile: 'skill-porting', baseDir: base });
  const fresh = oc.createOpenCodeJob({ binary: 'opencode', profile: 'skill-porting', baseDir: base });
  const past = new Date(Date.now() - 24 * 3600 * 1000);
  fs.utimesSync(path.join(old.root, '.native-agent-core-job'), past, past);
  const removed = oc.sweepStaleJobs({ baseDir: base });
  assert.deepEqual(removed, [path.basename(old.root)]);
  assert.ok(fs.existsSync(fresh.root));
  fs.rmSync(base, { recursive: true, force: true });
});
