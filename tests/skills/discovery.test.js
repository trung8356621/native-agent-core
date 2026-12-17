'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { skills } = require('../../src/index');
const { copyFixture } = require('./helpers');

const { importLocalSource, discoverSkills, parseFrontmatter } = skills;

async function catalog() {
  const snap = await importLocalSource({ path: copyFixture() });
  return { snap, cat: discoverSkills(snap) };
}

test('frontmatter parser handles folded text, lists, maps and malformed input without throwing', () => {
  const ok = parseFrontmatter('---\nname: x\ndescription: >\n  one\n  two\ntags: [a, "b"]\nmetadata:\n  version: "1.0"\n  nested:\n    - k: v\n---\nbody');
  assert.equal(ok.data.description, 'one two\n');
  assert.deepEqual(ok.data.tags, ['a', 'b']);
  assert.equal(ok.data.metadata.version, '1.0');
  assert.deepEqual(ok.data.metadata.nested, [{ k: 'v' }]);
  assert.equal(ok.body, 'body');

  const proto = parseFrontmatter('---\n__proto__:\n  polluted: true\nname: y\n---\n');
  assert.equal({}.polluted, undefined);
  assert.ok(proto.errors.some((e) => e.code === 'frontmatter_forbidden_key'));
  assert.ok(parseFrontmatter('---\nname: x\n').errors.some((e) => e.code === 'frontmatter_unterminated'));
  assert.ok(parseFrontmatter('---\nname: *alias\n---\n').errors.some((e) => e.code === 'frontmatter_unsupported_feature'));
  assert.equal(parseFrontmatter('# no frontmatter').present, false);
});

test('discovers multiple and nested skills, agents and documents; not every Markdown file is a skill', async () => {
  const { cat } = await catalog();
  const ids = cat.skills.map((s) => s.id).sort();
  assert.deepEqual(ids, ['alpha-writing', 'alpha-writing--extensions-extra-skills', 'bad-meta', 'beta-audit', 'beta-nested-check', 'injected-skill']);
  const beta = cat.skills.find((s) => s.id === 'beta-audit');
  assert.deepEqual(beta.subSkills, ['beta-nested-check']);
  assert.ok(!beta.files.some((f) => f.path.startsWith('skills/beta/nested/')), 'nested skill files belong to the nested skill');
  assert.equal(cat.agents.length, 1);
  assert.deepEqual(cat.agents[0].tools, ['Read', 'Bash', 'Write']);
  assert.ok(beta.agents.includes('agents/beta-audit.md'));
  assert.ok(cat.documents.some((d) => d.path === 'README.md' && d.kind === 'readme'));
  assert.ok(cat.documents.some((d) => d.path === 'shared/glossary.md' && d.kind === 'knowledge'));
  assert.ok(!cat.skills.some((s) => s.entry === 'README.md'));
});

test('frontmatter metadata, roles, references, circular references and shared references', async () => {
  const { cat } = await catalog();
  const alpha = cat.skills.find((s) => s.id === 'alpha-writing');
  assert.equal(alpha.category, 'writing');
  assert.equal(alpha.version, '1.2.0');
  assert.equal(alpha.author, 'Example');
  assert.equal(alpha.license, 'MIT');
  assert.deepEqual(alpha.tags, ['writing', 'review']);
  assert.equal(alpha.files.find((f) => f.path === 'skills/alpha/references/guide.md').role, 'reference');
  assert.equal(alpha.files.find((f) => f.path === 'skills/alpha/SKILL.md').role, 'instructions');
  assert.deepEqual(alpha.sharedReferences, ['shared/glossary.md']);
  assert.ok(alpha.diagnostics.some((d) => d.code === 'circular_reference' && /loop-a\.md -> .*loop-b\.md -> .*loop-a\.md/.test(d.message)));
  assert.equal(alpha.profile, 'knowledge');
  assert.equal(alpha.portability, 'knowledge_only');
  assert.ok(alpha.trackedFiles.some((f) => f.path === 'shared/glossary.md'));
  assert.ok(cat.sharedReferences.some((r) => r.path === 'shared/glossary.md' && r.usedBy.includes('alpha-writing')));
});

test('duplicate ids are renamed deterministically and reported', async () => {
  const { cat } = await catalog();
  const dup = cat.skills.find((s) => s.id === 'alpha-writing--extensions-extra-skills');
  assert.equal(dup.duplicateOf, 'alpha-writing');
  assert.ok(cat.diagnostics.some((d) => d.code === 'duplicate_id'));
  assert.equal(new Set(cat.skills.map((s) => s.id)).size, cat.skills.length);
});

test('malformed metadata and missing references produce diagnostics, not crashes', async () => {
  const { cat } = await catalog();
  const bad = cat.skills.find((s) => s.id === 'bad-meta');
  assert.ok(bad.diagnostics.some((d) => d.code.startsWith('frontmatter_') || d.code === 'missing_name'));
  const beta = cat.skills.find((s) => s.id === 'beta-audit');
  assert.ok(beta.diagnostics.some((d) => d.code === 'missing_reference' && /not-there\.md/.test(d.message)));
});

test('detects runtime, tool, MCP and credential dependencies with evidence; optional hints are respected', async () => {
  const { cat } = await catalog();
  const beta = cat.skills.find((s) => s.id === 'beta-audit');
  const byId = Object.fromEntries(beta.requirements.map((r) => [r.id, r]));
  assert.ok(byId['shell:shell'].required && byId['shell:shell'].declared);
  assert.ok(byId['network:network.fetch'].required);
  assert.ok(byId['script:scripts/run.py'].required);
  assert.equal(byId['script:scripts/run.py'].resolved, true);
  assert.ok(byId['runtime:runtime.python']);
  assert.equal(byId['mcp:mcp.analytics.get_traffic'].required, false, 'optional MCP mention');
  assert.ok(byId['credential:credential.acme_service_api_key']);
  assert.ok(byId['network:network.fetch'].evidence[0].line > 0);
  assert.equal(beta.profile, 'external_runtime');
  assert.equal(beta.portability, 'needs_external_service');
  assert.deepEqual(beta.io.inputs.map((i) => i.name), ['url']);
  // Agent tools flow into the skill as optional requirements.
  assert.equal(byId['filesystem:filesystem.write'].required, false);
  assert.equal(byId['filesystem:filesystem.write'].via, 'agent:beta-audit');
});

test('discovery redacts secrets from metadata and evidence', async () => {
  const { cat } = await catalog();
  const text = JSON.stringify(cat);
  assert.equal(/ghp_[A-Za-z0-9]{20,}/.test(text), false);
});
