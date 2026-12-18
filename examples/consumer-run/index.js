'use strict';
const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {createAgent}=require('../..');

async function main(){
  const workspace=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'sdk-demo-'));
  const externalRunId='batch-42', log=[];
  const run=new AbortController();
  let calls=0, aborted=false, committed=0, signalStarted;
  const started=new Promise(resolve=>{signalStarted=resolve;});
  // Synthetic MCP endpoint. The host owns cancellation of work already dispatched.
  const server=http.createServer(async (req,res)=>{
    let body='';
    for await(const chunk of req) body+=chunk;
    const msg=JSON.parse(body);
    if(msg.method!=='tools/call'||msg.params.name!=='read'||run.signal.aborted){
      res.writeHead(403);res.end();return;
    }
    if(++calls===2){
      const stop=once(run.signal,'abort');
      signalStarted();
      await stop;
      aborted=true;
    }
    if(!run.signal.aborted) committed++;
    res.end(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{content:[{type:'text',text:'sample'}]}}));
  });
  let agent,session;
  try{
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    agent=createAgent({appId:'consumer-demo',workspace,provider:'mock-acp',profile:'restricted',
      mockAgentPath:path.join(__dirname,'mock.cjs'),
      mcpServers:[{type:'http',name:'sample',url:'http://127.0.0.1:'+server.address().port+'/mcp',headers:[]}],
      appTools:{'sample/read':'record.read'},
      permissions:{userId:'test',onRequest:view=>view.operation==='app' && view.resources[0].value==='record.read'?'allow':'deny'}});
    // externalRunId is copied by the SDK onto every event, audit event and outcome; the budget covers all turns.
    session=await agent.createSession({externalRunId,budget:{maxTurns:2,maxToolCalls:5,maxDurationMs:20000}});
    const onEvent=({externalRunId:runId,appId,sessionId,turnId,correlationId,type})=>log.push({runId,appId,sessionId,turnId,correlationId,type});
    const turn=()=>session.run({prompt:'Read sample',onEvent,signal:run.signal,timeoutMs:5000});
    const first=await turn();
    assert.equal(first.text,'sample');
    assert.equal(first.security.trusted,true);
    assert.equal(first.outcome.status,'completed');
    const second=turn();
    await Promise.race([started,second.then(()=>{throw Error('second call ended too early');})]);
    // Host cancellation: the same signal stops the turn and the MCP work the host already dispatched.
    run.abort();
    const outcome=await second.then(r=>r.outcome.status,e=>e.outcome.status);
    // Cancelling while the provider has not confirmed the tool's end state fails closed (security_violation).
    assert.ok(['cancelled','security_violation'].includes(outcome));
    assert.ok(aborted && calls===2 && committed===1);
    // maxTurns=2: a third turn is refused before the model is called.
    const third=await session.run({prompt:'Read sample',onEvent}).catch(e=>e);
    assert.equal(third.outcome.status,'budget_exceeded');
    assert.equal(third.outcome.budget.limit,'maxTurns');
    assert.ok(log.every(e=>e.runId===externalRunId));
    assert.equal(log.at(-1).type,'turn.outcome');
    assert.equal(log.at(-1).turnId,null);
    assert.equal(new Set(log.map(e=>e.turnId).filter(Boolean)).size,2);
    console.log(JSON.stringify({externalRunId,outcome,third:third.outcome.status,calls,committed,aborted,events:log.length}));
  }finally{
    run.abort();
    await session?.close();
    await agent?.shutdown();
    server.close();
    server.closeAllConnections();
    fs.rmSync(workspace,{recursive:true,force:true});
  }
}
module.exports=main;
if(require.main===module) main().catch(err=>{console.error(err);process.exitCode=1;});
