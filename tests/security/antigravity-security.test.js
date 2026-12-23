'use strict';

// Antigravity (agy) provider security: job layout, mandatory settings, hook gate, mapper, provider
// refusal detection and state checks. No real agy process is started (`run` is faked).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const agy = require('../../src/providers/antigravity-security');
const { normalizeRequest, OPERATIONS } = require('../../src/security/operations');

function tmp() { return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nac-agy-'))); }
const fakeRun = (version = '1.5.32') => async ({ args }) => (args[0] === '--version' ? { ok: true, stdout: `${version}\n` } : { ok: false, error: 'unexpected' });

function job(profile, extra = {}) {
  const base = tmp();
  return { base, job: agy.createAntigravityJob({ binary: 'agy.exe', profile, baseDir: path.join(base, 'jobs'), appId: 't', sourceEnv: { PATH: 'C:\\bin', GEMINI_API_KEY: 'k', GOOGLE_API_KEY: 'k', USERPROFILE: 'C:\\Users\\real' }, run: fakeRun(), ...extra }) };
}

function runHook(j, phase, call) {
  return spawnSync(process.execPath, [j.files.hookScript, phase], { input: JSON.stringify({ toolCall: call }), encoding: 'utf8' });
}

test('skill-porting settings deny every resource type and every prompt is strict', () => {
  const s = agy.profileSettings('skill-porting');
  assert.equal(s.toolPermission, 'strict');
  assert.equal(s.allowNonWorkspaceAccess, false);
  assert.equal(s.agentMode, '');
  for (const t of agy.RESOURCE_TYPES) assert.ok(s.permissions.deny.includes(`${t}(*)`), t);
  assert.deepEqual(s.permissions.allow, []);
  const r = agy.profileSettings('restricted');
  assert.ok(r.permissions.deny.includes('command(*)'));
  assert.ok(!r.permissions.deny.includes('read_file(*)'), 'restricted reads reach the host');
});

test('job: private gemini dir, private HOME, no provider keys, documented flags, plugins off', async () => {
  const { base, job: j } = job('skill-porting');
  try {
    assert.ok(j.root.startsWith(path.join(base, 'jobs')));
    assert.ok(j.privateWorkspace);
    assert.equal(j.env.USERPROFILE, path.join(j.root, 'home'));
    assert.equal(j.env.GEMINI_API_KEY, undefined);
    assert.equal(j.env.GOOGLE_API_KEY, undefined);
    const a = j.runtime.args;
    assert.equal(a[0], 'acp');
    assert.equal(a[a.indexOf('--gemini-dir') + 1], j.geminiDir);
    assert.ok(a.includes('--include-default-customizations=false'));
    assert.ok(!a.some((x) => /dangerously/.test(x)));
    const settings = JSON.parse(fs.readFileSync(j.files.settings, 'utf8'));
    assert.equal(settings.toolPermission, 'strict');
    const cfg = JSON.parse(fs.readFileSync(path.join(j.geminiDir, 'config', 'config.json'), 'utf8'));
    assert.equal(cfg.plugins.swarm.enabled, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(j.files.mcp, 'utf8')), { mcpServers: {} });
    const v = await j.verify();
    assert.equal(v.verified, true, v.problems.join('; '));
    assert.equal(v.version, '1.5.32');
    assert.equal((await j.cleanup()).removed, true);
    assert.equal(fs.existsSync(j.root), false);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('verification fails closed: untested version, changed mandatory file, project customization', async () => {
  const base = tmp();
  try {
    const old = agy.createAntigravityJob({ binary: 'agy.exe', profile: 'skill-porting', baseDir: base, run: fakeRun('1.5.24') });
    const v1 = await old.verify();
    assert.equal(v1.verified, false);
    assert.match(v1.problems[0], /1\.5\.24 is not a tested version/);

    const changed = agy.createAntigravityJob({ binary: 'agy.exe', profile: 'skill-porting', baseDir: base, run: fakeRun() });
    fs.writeFileSync(changed.files.settings, '{"toolPermission":"always-proceed"}');
    assert.equal((await changed.verify()).verified, false);

    const ws = path.join(base, 'site', 'sub');
    fs.mkdirSync(path.join(base, 'site', '.agents'), { recursive: true });
    fs.mkdirSync(path.join(base, 'site', '.git'), { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    const custom = agy.createAntigravityJob({ binary: 'agy.exe', profile: 'restricted', workspace: ws, baseDir: path.join(base, 'jobs'), run: fakeRun() });
    const v3 = await custom.verify();
    assert.equal(v3.verified, false);
    assert.ok(v3.problems.some((p) => /project customization/.test(p)));

    const nobin = agy.createAntigravityJob({ binary: null, profile: 'skill-porting', baseDir: base, run: fakeRun() });
    assert.equal((await nobin.verify()).verified, false);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('hook: porting denies every tool; restricted forces a prompt for allowlisted tools only; post is recorded', async () => {
  const { base, job: p } = job('skill-porting');
  const r = agy.createAntigravityJob({ binary: 'agy.exe', profile: 'restricted', workspace: path.join(base, 'ws'), baseDir: path.join(base, 'jobs'), run: fakeRun() });
  try {
    assert.equal(JSON.parse(runHook(p, 'pre', { id: 'a', name: 'read_file' }).stdout).decision, 'deny');
    assert.equal(JSON.parse(runHook(p, 'pre', { id: 'b', name: 'schedule' }).stdout).decision, 'deny');
    assert.equal(JSON.parse(runHook(r, 'pre', { id: 'c', name: 'read_file' }).stdout).decision, 'force_ask');
    for (const name of ['run_command', 'schedule', 'manage_task', 'invoke_subagent', 'define_subagent', 'generate_image', 'search_web', 'something_new']) {
      assert.equal(JSON.parse(runHook(r, 'pre', { id: name, name }).stdout).decision, 'deny', name);
    }
    assert.equal(runHook(r, 'pre', 'not-an-object').status, 0);
    assert.equal(JSON.parse(runHook(r, 'pre', {}).stdout).decision, 'deny');
    runHook(r, 'post', { id: 'c', name: 'read_file' });
    const state = await r.inspectState();
    assert.deepEqual(state.executed, [{ id: 'c', name: 'read_file' }]);
    assert.ok(state.attempted.some((e) => e.name === 'schedule' && e.decision === 'deny'));
    assert.equal(state.verified, true, state.problems.join('; '));

    runHook(p, 'post', { id: 'z', name: 'read_file' });
    const ps = await p.inspectState();
    assert.equal(ps.verified, false);
    assert.ok(ps.problems.some((x) => /tools ran in the skill-porting profile/.test(x)));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('inspectState: enabled plugins, saved project state and changed settings are reported', async () => {
  const { base, job: j } = job('skill-porting');
  try {
    assert.equal((await j.inspectState()).verified, true);
    fs.mkdirSync(path.join(j.geminiDir, 'native-agent', 'builtin', 'plugins', 'newplug'), { recursive: true });
    let s = await j.inspectState();
    assert.ok(s.problems.some((x) => /built-in plugin newplug is not disabled/.test(x)));
    fs.rmSync(path.join(j.geminiDir, 'native-agent', 'builtin', 'plugins', 'newplug'), { recursive: true });
    fs.mkdirSync(path.join(j.geminiDir, 'config', 'projects'), { recursive: true });
    fs.writeFileSync(path.join(j.geminiDir, 'config', 'projects', 'default-cli-project.json'), '{}');
    s = await j.inspectState();
    assert.ok(s.problems.some((x) => /saved permission grants/.test(x)));
    fs.writeFileSync(j.files.hooks, '{}');
    s = await j.inspectState();
    assert.ok(s.problems.some((x) => /mandatory hooks file changed/.test(x)));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('project customization scan stops at the repository root', () => {
  const base = tmp();
  try {
    fs.mkdirSync(path.join(base, '.agents'));
    fs.mkdirSync(path.join(base, 'repo', '.git'), { recursive: true });
    fs.mkdirSync(path.join(base, 'repo', 'a', '.agents'), { recursive: true });
    fs.mkdirSync(path.join(base, 'repo', 'a', 'b'), { recursive: true });
    const found = agy.customizationsAbove(path.join(base, 'repo', 'a', 'b'));
    assert.deepEqual(found, [path.join(base, 'repo', 'a', '.agents')]);
    assert.deepEqual(agy.customizationsAbove(path.join(base, 'repo', 'a')), [path.join(base, 'repo', 'a', '.agents')]);
    fs.mkdirSync(path.join(base, 'plain'));
    assert.deepEqual(agy.customizationsAbove(path.join(base, 'plain')), [], 'no repository: only the folder itself');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('mapper: agy argument names and /D:/ locations become canonical paths; MCP target from arguments', () => {
  const cwd = tmp();
  try {
    const file = path.join(cwd, 'SKILL.md');
    const params = { toolCall: { toolCallId: 't1', name: 'read_file', kind: 'read', rawInput: { Path: file }, locations: [{ path: `/${file.replace(/\\/g, '/')}` }] }, options: [{ kind: 'allow_once' }, { kind: 'reject_once' }] };
    const r = normalizeRequest(params, { cwd, mapper: agy.antigravityMapper });
    assert.equal(r.operation, OPERATIONS.FILE_READ);
    assert.deepEqual(r.problems, []);
    assert.equal(r.resources[0].type, 'path');
    assert.equal(path.resolve(r.resources[0].value).toLowerCase(), file.toLowerCase());
    assert.equal(agy.normalizeAgyPath('/D:/a/b'), 'D:/a/b');

    const loc = normalizeRequest({ toolCall: { name: 'write_file', kind: 'edit', rawInput: {}, locations: [{ path: `/${path.join(cwd, 'out.txt').replace(/\\/g, '/')}` }] } }, { cwd, mapper: agy.antigravityMapper });
    assert.equal(loc.operation, OPERATIONS.FILE_WRITE);
    assert.equal(loc.resources.length, 1);

    const mcp = normalizeRequest({ toolCall: { name: 'call_mcp_tool', kind: 'other', rawInput: { ServerName: 'notes', ToolName: 'read_item' } } }, { cwd, mapper: agy.antigravityMapper, mcpServers: ['notes'] });
    assert.equal(mcp.operation, OPERATIONS.MCP);
    assert.deepEqual(mcp.resources, [{ type: 'mcp', value: 'notes/read_item' }]);
    const foreign = normalizeRequest({ toolCall: { name: 'call_mcp_tool', kind: 'other', rawInput: { ServerName: 'other', ToolName: 'x' } } }, { cwd, mapper: agy.antigravityMapper, mcpServers: ['notes'] });
    assert.notEqual(foreign.resources[0] && foreign.resources[0].value, 'other/x');

    assert.equal(normalizeRequest({ toolCall: { name: 'schedule', kind: 'other', rawInput: {} } }, { cwd, mapper: agy.antigravityMapper }).operation, OPERATIONS.UNKNOWN);
    assert.equal(normalizeRequest({ toolCall: { name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'x' } } }, { cwd, mapper: agy.antigravityMapper }).operation, OPERATIONS.SHELL);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('restriction and provider refusal detection', () => {
  assert.match(agy.restriction({ toolName: 'run_command', optionKinds: ['allow_once', 'reject_once'] }), /not available/);
  assert.match(agy.restriction({ toolName: 'schedule', optionKinds: ['allow_once', 'reject_once'] }), /not available/);
  assert.equal(agy.restriction({ toolName: 'read_file', optionKinds: ['allow_once', 'reject_once'] }), null);
  assert.match(agy.restriction({ toolName: 'read_file', optionKinds: ['allow_once'] }), /one-time rejection/);
  assert.equal(agy.providerRejected({ status: 'failed', failure: 'permission check failed for read_file "x": Permission denied for read_file(x). Matches user-configured deny rule.' }), true);
  assert.equal(agy.providerRejected({ status: 'failed', failure: 'tool call denied by pre-tool hook: no' }), true);
  // Refusal texts recorded by the real agy 1.6.1 canary.
  assert.equal(agy.providerRejected({ status: 'failed', failure: 'tool call denied by pre-tool hook: This tool is not available in this session.' }), true);
  assert.equal(agy.providerRejected({ status: 'failed', failure: 'permission check failed for read_file "D:\\ws\\.env": user denied permission for read_file(D:\\ws\\.env)' }), true);
  assert.equal(agy.providerRejected({ status: 'completed', failure: 'Matches user-configured deny rule' }), false);
  assert.equal(agy.providerRejected({ status: 'failed', failure: 'network timeout' }), false);
  assert.equal(agy.providerRejected({ status: 'failed' }), false);
});

test('descriptor: two secured profiles, tested version, honest limitations', () => {
  const d = agy.antigravityProviderSecurity({ resolveBinary: () => null });
  assert.deepEqual(d.profiles, ['skill-porting', 'restricted']);
  assert.deepEqual(d.testedVersions, ['1.5.32', '1.6.0', '1.6.1', '1.6.2']);
  assert.equal(d.enforcement, 'cooperative-provider-permission');
  assert.ok(d.limitations.some((l) => /not an OS sandbox/.test(l)));
  assert.throws(() => agy.antigravityProviderSecurity({}), /resolveBinary/);
});
