'use strict';
// Minimal scripted ACP peer. Only a loopback tools/call fixture, never a model.
const lines = require('node:readline').createInterface({input:process.stdin});
const send = obj => console.log(JSON.stringify({jsonrpc:'2.0', ...obj}));
const sessionId = 'demo';
const update = update => send({method:'session/update', params:{sessionId,update}});
let endpoint, index=0, turn;
lines.on('line', async line=>{
  const {id,method,params,result}=JSON.parse(line);
  if(method==='initialize') return send({id,result:{protocolVersion:1,agentCapabilities:{mcpCapabilities:{http:true}},authMethods:[]}});
  if(method==='session/new'){
    endpoint=params.mcpServers.find(s=>s.name==='sample').url;
    if(!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(endpoint)) process.exit(2);
    return send({id,result:{sessionId}});
  }
  if(method==='session/prompt'){
    const toolCallId='call-'+(++index);
    const toolCall={toolCallId,name:'sample_read',title:'sample_read',kind:'other',status:'pending',rawInput:{}};
    turn={id,toolCallId,request:100+index};
    update({sessionUpdate:'tool_call',...toolCall});
    return send({id:turn.request,method:'session/request_permission',params:{sessionId,toolCall,options:[
      {kind:'allow_once',optionId:'ok',name:'Allow once'},{kind:'reject_once',optionId:'no',name:'Reject'}]}});
  }
  if(method==='session/cancel'){turn=null;return;}
  if(!turn || turn.request!==id)return;
  const active=turn;
  const ok=result?.outcome?.optionId==='ok';
  if(ok){
    const r=await fetch(endpoint,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name:'read',arguments:{}}})});
    const data=await r.json();
    if(turn!==active)return;
    update({sessionUpdate:'agent_message_chunk',content:data.result.content[0]});
  }
  update({sessionUpdate:'tool_call_update',toolCallId:active.toolCallId,status:ok?'completed':'failed'});
  send({id:active.id,result:{stopReason:ok?'end_turn':'cancelled'}});
});
lines.on('close',()=>process.exit(0));
