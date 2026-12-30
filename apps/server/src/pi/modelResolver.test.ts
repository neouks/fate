import test from 'node:test';
import assert from 'node:assert/strict';
import type {Database} from '../db/index.js';
import {makeModelResolver} from './modelResolver.js';

test('PI refreshes the selected provider locally on a live switch and rechecks stale credentials',async()=>{
  let active=3;
  const db={
    query:async(sql:string)=>({rows:sql.includes('FROM tasks')?[{
      active_llm_profile_id:active,llm_chain_revision:active,chain:[{profile_id:active,status:'ready'}],
    }]:[]}),
    platform:()=>({
      getSetting:async()=>null,
      profileByID:async(id:number)=>({id,name:'fixture',model:'fixture',baseURL:'https://example.invalid/v1',
        apiKey:'fixture-key',contextWindowK:32,maxTokens:2048,format:'openai'}),
    }),
  } as unknown as Database;
  const {modelRuntime:runtime,model}=await makeModelResolver(db)(41,'worker');
  const route=(signal?:AbortSignal)=>runtime.resolveModel(model,[],{reason:'continuation',thinkingLevel:'off',signal});
  assert.equal((await route()).model.provider,'fate-p3');
  const refresh=runtime.refresh.bind(runtime),hasAuth=runtime.hasConfiguredAuth.bind(runtime);
  const calls:string[][]=[];
  runtime.refresh=async options=>{
    if(options?.providers){
      assert.equal(options.allowNetwork,false);
      calls.push([...options.providers]);
    }
    return refresh(options);
  };
  active=6;
  let stale=true;
  runtime.hasConfiguredAuth=provider=>{
    if(provider==='fate-p6'&&stale){stale=false;return false;}
    return hasAuth(provider);
  };
  assert.equal((await route()).model.provider,'fate-p6');
  assert.deepEqual(calls,[['fate-p6'],['fate-p6']]);
  assert.equal((await route()).model.provider,'fate-p6');
  assert.equal(calls.length,2);
  runtime.hasConfiguredAuth=()=>false;
  await assert.rejects(route(),/配置 #6 未找到可用凭据.*未发送/);
  assert.equal(calls.length,3);
  await assert.rejects(route(AbortSignal.abort()),{name:'AbortError'});
  assert.equal(calls.length,3);
});


test('Worker budget follows its runtime across retries, compaction and model switches',async()=>{
  let active=3;
  const queries:unknown[][]=[];
  const db={
    query:async(sql:string,args:unknown[])=>{
      if(sql.includes('FROM measured')){
        queries.push(args);
        return {rows:[{input_tokens:args[1]==='run-a'?'1200':'0',output_tokens:'0',pending_calls:'0',
          uncertain:'0',unverified_calls:'0',verified_cache_read:'0'}]};
      }
      return {rows:sql.includes('FROM tasks')?[{
        active_llm_profile_id:active,llm_chain_revision:active,chain:[{profile_id:active,status:'ready'}],
      }]:[]};
    },
    platform:()=>({getSetting:async()=>null,
      profileByID:async(id:number)=>({id,name:'fixture',model:'fixture',baseURL:'https://example.invalid/v1',
        apiKey:'fixture-key',contextWindowK:32,maxTokens:2048,format:'openai'}),
    }),
  } as unknown as Database;
  const {modelRuntime:runtime,model,modelPolicy:policy}=await makeModelResolver(db)(41,'worker');
  policy!.setRuntimeID!('run-a');
  policy!.setScope!({intentID:2,turnID:'turn-a'});
  assert.equal((await policy!.workerTokenBudget!())!.used,1200);
  policy!.setPurpose!('compaction');
  assert.equal((await policy!.workerTokenBudget!())!.used,1200);
  active=6;
  await runtime.resolveModel(model,[],{reason:'continuation',thinkingLevel:'off'});
  policy!.setPurpose!('conversation');
  assert.equal((await policy!.workerTokenBudget!())!.used,1200);
  assert.deepEqual(queries,[[41,'run-a'],[41,'run-a'],[41,'run-a']]);
  policy!.setRuntimeID!('run-b');
  policy!.setScope!({intentID:2,turnID:'turn-b'});
  assert.equal((await policy!.workerTokenBudget!())!.used,0);
  assert.deepEqual(queries.at(-1),[41,'run-b']);
});
