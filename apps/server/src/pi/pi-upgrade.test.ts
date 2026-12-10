import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {SessionManager, type ToolDefinition} from '@earendil-works/pi-coding-agent';
import {buildModelSource} from './providerFromProfile.js';
import {AgentRunner} from './runner.js';

function response(toolCall?:string) {
  return new Response(JSON.stringify({id:'fixture',object:'chat.completion',created:1,model:'fixture',
    choices:[{index:0,message:{role:'assistant',content:toolCall?null:'{"ok":true}',
      ...(toolCall?{tool_calls:[{id:toolCall,type:'function',function:{name:'probe',arguments:'{}'}}]}:{})},
      finish_reason:toolCall?'tool_calls':'stop'}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}}),
    {headers:{'Content-Type':'application/json'}});
}

for(const [baseURL,model,preserves] of [
  ['https://api.deepseek.com/v1','deepseek-flash',true],
  ['https://api.deepseek.com','deepseek-v4-pro',false],
  ['https://relay.invalid/v1','deepseek-flash',false],
  ['https://api.deepseek.com.relay.invalid/v1','deepseek-flash',false],
] as const) {
  test(`PI transcript capability: ${baseURL} / ${model}`,async()=>{
    const source=await buildModelSource({id:1,name:'fixture',model,baseURL,apiKey:'fixture',format:'openai',
      streaming:false,thinkingType:'disabled',contextWindowK:128,maxTokens:256});
    const payloads:Array<{messages:Array<{role:string;content:unknown}>}>=[];
    const fetcher:typeof fetch=async(input,init)=>{
      const body=init?.body??(input instanceof Request?await input.text():undefined);
      payloads.push(JSON.parse(String(body)));return response();
    };
    const first={role:'user' as const,content:'First question',timestamp:1};
    const result=await source.modelRuntime.completeSimple(source.model,{systemPrompt:'Static rules',messages:[first]},
      {fetch:fetcher,reasoning:'off'});
    assert.equal(result.stopReason,'stop',result.errorMessage);
    const next=await source.modelRuntime.completeSimple(source.model,{systemPrompt:'Static rules',messages:[first,result,
      {role:'system',content:'Additional rules',timestamp:2},{role:'user',content:'Next question',timestamp:3}]},
      {fetch:fetcher,reasoning:'off'});
    assert.equal(next.stopReason,'stop',next.errorMessage);
    if(preserves){
      assert.deepEqual(payloads[1].messages.slice(0,payloads[0].messages.length),payloads[0].messages);
      assert.equal(payloads[1].messages[3].role,'system');
      assert.equal(payloads[1].messages[3].content,'Additional rules');
    }else{
      assert.equal(payloads[1].messages.filter(m=>m.role==='system').length,1);
      assert.match(String(payloads[1].messages[0].content),/Additional rules/);
    }
  });
}

test('bounded PI run history preserves every native persisted tool turn',{timeout:20_000},async t=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'fate-pi-upgrade-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const source=await buildModelSource({id:1,name:'fixture',model:'fixture',baseURL:'https://fixture.invalid/v1',
    apiKey:'fixture',format:'openai',streaming:false,thinkingType:'disabled',contextWindowK:128,maxTokens:256});
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>response(++calls<=3?`call_${calls}`:undefined));
  const probe={name:'probe',label:'Probe',description:'Read fixture',parameters:{type:'object',properties:{}},
    async execute(){return {content:[{type:'text' as const,text:'fixture result'}]};}} as ToolDefinition;
  const sessionDir=path.join(cwd,'sessions');
  const runner=await AgentRunner.create({...source,cwd,agentDir:path.join(cwd,'agent'),sessionDir,
    boundedRunHistory:true,systemPrompt:'Use probe.',customTools:[probe],toolAllowlist:['probe'],maxTurns:8});
  try{
    await runner.prompt('Read three fixtures.');
    assert.equal(calls,4);
    const diagnostics=runner.runHistoryDiagnostics;
    assert.equal(diagnostics.mode,'last-turn');
    assert.ok(diagnostics.omitted_messages>=6);
    assert.equal(diagnostics.last_result_messages,1);
    assert.ok(runner.sessionFile);
    const restored=SessionManager.open(runner.sessionFile,sessionDir,cwd);
    const messages=restored.getEntries().filter(e=>e.type==='message').map(e=>e.message);
    assert.equal(messages.filter(m=>m.role==='toolResult').length,3);
    assert.equal(messages.filter(m=>m.role==='assistant').length,4);
    assert.equal(messages.filter(m=>m.role==='user').length,1);
    assert.equal(path.dirname(restored.getSessionFile()!),sessionDir);
  }finally{await runner.dispose();}
});
