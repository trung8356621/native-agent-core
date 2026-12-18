'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createAgent, createPermissionEngine } = require('../..');
const { normalizeRequest } = require('../../src/security/operations');
const fake = path.resolve(__dirname, '../fixtures/fake-acp-agent.js');
const server = name => ({ name, type:'http', url:'http://127.0.0.1:9/mcp', headers:[] });
const prompt = 'CANARY_MCP tool=notes_read_item';
function setup(t, id, permissions, flags = '') {
  const workspace = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'consumer-'));
  const script = path.join(workspace,'provider.cjs');
  fs.writeFileSync(script, flags + 'require(' + JSON.stringify(fake) + ');');
  const agent = createAgent({ appId:id, workspace, jobsDir:path.join(workspace,'.runtime/jobs'), provider:'mock-acp',
    mockAgentPath:script, permissions, profile:'restricted', mcpServers:[server('notes')], appTools:{'notes/read_item':'notes.read'} });
  t.after(async () => { await agent.shutdown(); fs.rmSync(workspace,{recursive:true,force:true}); });
  return agent;
}
test('same tool on two servers needs a qualified mapping', () => {
  const ctx = {mcpServers:['notes','other'],appTools:{read_item:'notes.read','notes/read_item':'notes.read'}};
  const map = name => normalizeRequest({toolCall:{name,kind:'other'}},ctx);
  assert.equal(map('notes_read_item').operation,'app');
  assert.equal(map('other_read_item').operation,'mcp');
});
test('switching identity during approval cannot grant the next user access', async () => {
  let user='one';
  const engine=createPermissionEngine({appId:'sample',profile:'restricted',userId:()=>user,onRequest:()=>{
    user='two'; return {decision:'allow',scope:'persistent'};
  }});
  const r=await engine.evaluate({operation:'mcp',resources:[{type:'mcp',value:'notes/read'}]});
  assert.deepEqual(await engine.listRules(),[]);
  assert.equal(r.decision,'reject');
});
test('cancel revokes a pending decision and rejects a late answer', async t => {
  let start, finish, signal;
  const ready=new Promise(res=>{start=res;});
  const a=setup(t,'one',{onRequest:(_,ctx)=>new Promise(res=>{signal=ctx.signal;finish=res;start();})});
  const s=await a.createSession({});
  const done=s.run({prompt,timeoutMs:3000});
  await ready;
  s.cancel();
  finish({decision:'allow',scope:'persistent'});
  // The proxy aborts before the provider confirms terminal status. Fail closed.
  await assert.rejects(done, e=>e.kind==='security_violation' && e.security.violations.some(v=>v.type==='tool.ambiguous_state'));
  assert.ok(signal.aborted);
  assert.deepEqual(await a.permissionEngine.listRules(),[]);
});
test('pre-aborted turn never starts inference', async t=>{
  const s=await setup(t,'pre').createSession({});
  let starts=0;
  s.on('event',e=>{if(e.type==='turn.started')starts++;});
  const result=await s.run({prompt:'hello',signal:AbortSignal.abort()});
  assert.equal(starts,0);
  assert.equal(result.status,'cancelled');
});
test('concurrent close is idempotent and final',async t=>{
  const a=setup(t,'close'), s=await a.createSession({});
  let count=0;
  a.on('event',e=>{if(e.type==='session.closed')count++;});
  await Promise.all([s.close(),s.close()]);
  assert.equal(count,1);
  await assert.rejects(s.run({prompt}),{kind:'offline'});
});
test('parallel sessions and apps do not share permissions or stream',async t=>{
  const a=setup(t,'alpha',{onRequest:v=>v.sessionId===x.id?'allow':'deny'});
  const b=setup(t,'beta',{onRequest:()=> 'deny'});
  const [x,y,z]=await Promise.all([a.createSession({}),a.createSession({}),b.createSession({})]);
  assert.equal(new Set([x.job.root,y.job.root,z.job.root]).size,3);
  assert.notEqual(a.runtimeDir,b.runtimeDir);
  assert.notEqual(a.mcp,b.mcp);
  const events=[[],[],[]];
  const results=await Promise.all([x,y,z].map((s,i)=>s.run({prompt,onEvent:e=>events[i].push(e)})));
  assert.deepEqual(results.map(r=>r.status),['completed','cancelled','cancelled']);
  for(const [i,s] of [x,y,z].entries()) assert.ok(events[i].length && events[i].every(e=>e.sessionId===s.id && e.appId===s.agent.appId));
});
test('provider crash and cleanup',async t=>{
  const s=await setup(t,'crash',{},'process.env.FAKE_CRASH="1";').createSession({});
  const root=s.job.root;
  await assert.rejects(s.run({prompt:'hello',timeoutMs:2500}));
  await s.close();
  assert.ok(!fs.existsSync(root));
});
test('cancel running inference',async t=>{
  const s=await setup(t,'infer',{},'process.env.FAKE_HANG="1";').createSession({});
  const r=await s.run({prompt:'hello',timeoutMs:2500,onEvent:e=>{if(e.type==='message.delta')s.cancel();}});
  assert.equal(r.status,'cancelled');
});
test('a session cannot be inherited by another signed-in user',async t=>{
  let user='first';
  const s=await setup(t,'session',{userId:()=>user,onRequest:()=> 'allow'}).createSession({});
  user='second';
  await assert.rejects(s.run({prompt}),{kind:'permission_denied'});
});
test('a permission engine belongs to one application',()=>{
  const permissions=createPermissionEngine({appId:'first',profile:'restricted'});
  assert.throws(()=>createAgent({appId:'second',permissions}),{kind:'permission_denied'});
});
test('a closed session cannot dispatch another tool or accept an approval',async t=>{
  let asked=0;
  const s=await setup(t,'closed',{onRequest:()=>{asked++;return 'allow';}}).createSession({});
  await s.close();
  assert.equal(s.resolvePermission('late',true),false);
  await assert.rejects(s.run({prompt}),{kind:'offline'});
  assert.equal(asked,0);
});
test('host abort stops the synthetic MCP operation and preserves correlation',async () => {
  await require('../../examples/consumer-run')();
});
