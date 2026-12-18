'use strict';

// Regressions found by the real-provider porting pilot (OpenCode ACP, free model).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createSkillManager } = require('../../src/index');
const { mockPortOutput } = require('../../src/skills/mock-agent');
const { copyFixture, HOST_CAPABILITIES, tmp } = require('./helpers');

function writeTree(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  return root;
}

test('an agent that shares a skill name is linked only when a skill delegates to it', async () => {
  const root = writeTree(tmp(), {
    LICENSE: 'MIT License\n\nCopyright (c) Example Authors\n',
    'skills/shape-check/SKILL.md': '---\nname: shape-check\ndescription: Check shapes.\n---\n# Shape check\nValidate shapes.\n',
    'skills/plan-maker/SKILL.md': '---\nname: plan-maker\ndescription: Make plans.\n---\n# Plan maker\nFor markup rules see `shape-check`.\n',
    'skills/full-audit/SKILL.md': '---\nname: full-audit\ndescription: Audit everything.\n---\n# Full audit\nSpawn the shape-check agent for markup.\n',
    'skills/solo-tool/SKILL.md': '---\nname: solo-tool\ndescription: Solo.\n---\n# Solo\nAsk lone-helper for help.\n',
    'agents/shape-check.md': '---\nname: shape-check\ndescription: Shape agent.\ntools: Read, Bash, WebFetch\n---\nRun checks.\n',
    'agents/lone-helper.md': '---\nname: lone-helper\ndescription: Helper agent.\ntools: Read\n---\nHelp.\n',
  });
  const manager = createSkillManager({ appId: 'regress' });
  const catalog = await manager.discover(await manager.importLocal({ path: root }));
  const byId = Object.fromEntries(catalog.skills.map((s) => [s.id, s]));
  // A pointer to the skill of the same name does not pull in the agent's tools.
  assert.deepEqual(byId['plan-maker'].agents, []);
  assert.equal(byId['plan-maker'].requirements.some((r) => r.id === 'shell:shell'), false);
  // Delegation wording links it; an agent whose name no skill uses is linked by a plain mention.
  assert.deepEqual(byId['full-audit'].agents, ['agents/shape-check.md']);
  assert.deepEqual(byId['solo-tool'].agents, ['agents/lone-helper.md']);
  assert.deepEqual(byId['shape-check'].agents, ['agents/shape-check.md']);
});

/** Mock porting agent whose answer is changed by `edit(output, request)`. */
function editingAgent(edit) {
  return {
    id: 'editing-mock', provider: 'mock', model: 'deterministic-mock',
    async complete({ prompt }) {
      const out = mockPortOutput(prompt);
      const request = JSON.parse(prompt.match(/<<<PORT_REQUEST_JSON_[0-9a-f]+>>>\n([\s\S]*?)\n<<<END_PORT_REQUEST_JSON/)[1]);
      edit(out, request);
      return { text: JSON.stringify(out) };
    },
  };
}

const PLAN_CONTRACT = { id: 'plan.topic_create', description: 'Plan a new topic (execution not enabled).', permissions: ['write'], availability: 'unavailable' };

test('an instruction naming a registered but unavailable write capability is kept as guidance, not a failure', async () => {
  const agent = editingAgent((out) => {
    out.instructions.push({ id: 'i-plan', order: 999, text: 'Propose a new topic for uncovered keywords.', capability_ids: ['plan.topic_create'], mandatory: false, source_refs: [] });
  });
  const manager = createSkillManager({ appId: 'regress', agent, capabilities: [...HOST_CAPABILITIES, PLAN_CONTRACT] });
  const source = await manager.importLocal({ path: copyFixture() });
  const preview = await manager.port({ source, skillIds: ['alpha-writing'], maxAttempts: 1 });
  const item = preview.items[0];
  assert.equal(item.status, 'ported');
  const doc = await manager.get('alpha-writing', { version: item.candidate_version });
  const ins = doc.instructions.find((i) => i.id === 'i-plan');
  assert.deepEqual(ins.capability_ids, []);
  assert.equal(doc.optional_capabilities.includes('plan.topic_create'), false);
  assert.equal(doc.required_capabilities.includes('plan.topic_create'), false);
  assert.ok(doc.limitations.some((l) => l.includes('plan.topic_create') && l.includes('guidance only')));
  assert.ok(doc.compatibility.violations.some((v) => v.code === 'permission_escalation' && v.capability_id === 'plan.topic_create'));
});

test('a mapping to an unavailable write capability is unsupported and recorded; an available one still fails', async () => {
  const mapToPlan = (out, request) => {
    const req = request.requirements.find((r) => r.required) || request.requirements[0];
    out.capability_mappings = [{ requirement_id: req.id, capability_id: 'plan.topic_create', status: 'compatible', handling: 'use_capability', reason: 'x' }];
  };
  const unavailable = createSkillManager({ appId: 'regress', agent: editingAgent(mapToPlan), capabilities: [...HOST_CAPABILITIES, PLAN_CONTRACT] });
  const src1 = await unavailable.importLocal({ path: copyFixture() });
  const p1 = await unavailable.port({ source: src1, skillIds: ['beta-audit'], maxAttempts: 1 });
  assert.equal(p1.items[0].status, 'ported');
  const m = p1.items[0].capability_mappings.find((x) => x.capability_id === 'plan.topic_create');
  assert.equal(m.status, 'unsupported');
  assert.ok(p1.items[0].compatibility.violations.some((v) => v.code === 'permission_escalation'));
  assert.notEqual(p1.items[0].compatibility.status, 'compatible');

  const available = createSkillManager({ appId: 'regress', agent: editingAgent((out) => {
    out.instructions.push({ id: 'i-write', order: 999, text: 'Create the topic now.', capability_ids: ['plan.topic_create'], mandatory: false, source_refs: [] });
  }), capabilities: [...HOST_CAPABILITIES, { ...PLAN_CONTRACT, availability: 'available' }] });
  const src2 = await available.importLocal({ path: copyFixture() });
  const p2 = await available.port({ source: src2, skillIds: ['beta-audit'], maxAttempts: 1 });
  assert.equal(p2.items[0].status, 'failed');
  assert.ok(p2.items[0].error.validation.some((e) => e.code === 'permission_escalation'));
});
