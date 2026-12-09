import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {ToolDefinition} from '@earendil-works/pi-coding-agent';
import {buildModelSource} from './providerFromProfile.js';
import {AgentRunner} from './runner.js';

async function runFailures(outcomes:boolean[],t:import('node:test').TestContext){
  const cwd=await mkdtemp(path.join(os.tmpdir(),'fate-worker-failures-'));
  const events:string[]=[];
  let requests=0,executions=0;
  const server=createServer(async(req,res)=>{
    for await(const _chunk of req){}
    requests++;
    const call=requests<=outcomes.length;
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:`fixture-${requests}`,object:'chat.completion',created:1,model:'fixture',choices:[{
      index:0,message:{role:'assistant',content:call?null:'done',...(call?{tool_calls:[{
        id:`call_${requests}`,type:'function',function:{name:'probe',arguments:'{}'},
      }]}:{})},finish_reason:call?'tool_calls':'stop',
    }],usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110}}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(cwd,{recursive:true,force:true});});
  const source=await buildModelSource({id:1,name:'fixture',model:'fixture',baseURL:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,
    apiKey:'fixture',format:'openai',streaming:false,thinkingType:'disabled',contextWindowK:128,maxTokens:256});
  const probe={name:'probe',label:'probe',description:'Fixture probe',parameters:{type:'object',properties:{}},
    async execute(){const failed=outcomes[executions++]!;return {content:[{type:'text' as const,text:failed?'failed':'ok'}],isError:failed};}} as ToolDefinition;
  const runner=await AgentRunner.create({...source,cwd,agentDir:path.join(cwd,'agent'),inMemory:true,
    systemPrompt:'Use the fixture probe.',customTools:[probe],toolAllowlist:['probe'],maxTurns:40,maxWrapupTurns:2,
    stopOnFinalResponse:true,settlementTools:[],platform:{role:'worker',taskID:1,policy:{version:'domain-v1',compaction:'native'}},
    onActivity:activity=>{if(activity.kind==='host_status'&&activity.phase)events.push(activity.phase);}});
  try{await runner.prompt('Run the fixture.');return {requests,executions,events,settlementReason:runner.settlementReason};}
  finally{await runner.dispose();}
}

test('a success resets the Worker failure streak, including across turns',{timeout:30_000},async t=>{
  const result=await runFailures([...Array(10).fill(true),false,...Array(10).fill(true)],t);
  assert.equal(result.executions,21);
  assert.equal(result.requests,22);
  assert.equal(result.settlementReason,undefined);
  assert.ok(!result.events.includes('tool_retries_exhausted'));
});

test('the eleventh consecutive Worker tool failure starts termination',{timeout:30_000},async t=>{
  const result=await runFailures(Array(11).fill(true),t);
  assert.equal(result.executions,11);
  assert.equal(result.settlementReason,'tool_retries_exhausted');
  assert.equal(result.events.filter(event=>event==='tool_retries_exhausted').length,1);
});
