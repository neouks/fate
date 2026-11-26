import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import Fastify,{type FastifyInstance} from 'fastify';
import {openDatabase,type Database} from '../db/index.js';
import {registerLLMManagementRoutes} from '../http/routes/llm-management.js';
import {registerTaskRoutes} from '../http/routes/tasks.js';
import {LLMRecording,LLM_RECORD_BODY_LIMIT,summarizeResponseShape} from './llm-recording.js';
import {buildModelSource} from './providerFromProfile.js';
import {closeUsageOutbox,configureUsageOutbox,meterProvider} from './usage-meter.js';
import type {AssistantMessage} from '@earendil-works/pi-ai';

test('the transport delivers the complete body while the stored capture is capped',async()=>{
  const recorder=new LLMRecording({messages:[]},['fixture-secret']);
  const source='fixture-secret '+'a'.repeat(LLM_RECORD_BODY_LIMIT-19)+'fixture-secret';
  const fetcher=recorder.wrap(async()=>new Response(source));
  assert.equal(await (await fetcher('http://127.0.0.1',{method:'POST',body:'fixture-secret'})).text(),source);
  let values:unknown[]=[];
  const db={transaction:async(run:(tx:Database)=>Promise<void>)=>run({
    query:async(_sql:string,args?:unknown[])=>{if(args)values=args;},
  } as Database)} as Database;
  await recorder.save(db,1,{model:'local',api:'openai-completions',content:[],stopReason:'stop'} as unknown as AssistantMessage,{inputTotal:200,output:4});
  assert.equal(values[3],'[redacted]');
  assert.match(String(values[4]),/^\[redacted\] /);
  assert.doesNotMatch(String(values[4]),/fixture/);
  assert(Buffer.byteLength(String(values[4]))<=LLM_RECORD_BODY_LIMIT);
  assert.deepEqual(values[7],['raw_response']);
  assert.deepEqual(JSON.parse(String(values[2])).metered_usage,{inputTotal:200,output:4});
});

test('output diagnostics expose JSON shape and byte counts without storing the content',()=>{
  const diagnostic=summarizeResponseShape({content:[{type:'text',text:'{"local":"fixture-secret"}'},
    {type:'thinking',thinking:'hidden-fixture'},{type:'toolCall',name:'local_fixture',id:'one',arguments:{private:'fixture-value'}}]});
  assert.equal(diagnostic.text_format,'json_object');
  assert.equal(diagnostic.tool_calls,1);
  assert.equal(diagnostic.reasoning_bytes,14);
  assert.doesNotMatch(JSON.stringify(diagnostic),/fixture|private/);
});

const dsn=process.env.TEST_LLM_RECORDING_DSN;
test('LLM recording toggle, real HTTP adapter capture, filtering and deletion preserve usage',{skip:!dsn&&'isolated PostgreSQL required'},async t=>{
  assert.match(new URL(dsn!).pathname,/^\/test_llm_recording_[a-z0-9_]+$/);
  process.env.SERIES_PG_DSN=dsn;
  const db=await openDatabase(),dir=await mkdtemp(join(tmpdir(),'fate-recording-test-'));
  configureUsageOutbox(db,dir);
  const app=Fastify();
  app.decorate('db',db);
  app.decorate('engine',{stop:async()=>undefined} as unknown as FastifyInstance['engine']);
  registerLLMManagementRoutes(app);
  registerTaskRoutes(app);
  t.after(async()=>{await app.close();await closeUsageOutbox(db);await db.close();await rm(dir,{recursive:true,force:true});});
  const exp=await db.createExploration('Synthetic recording test','Synthetic recording test');
  const taskID=Number((await db.query("INSERT INTO tasks(exploration_id,description,goal) VALUES($1,'fixture','local') RETURNING id",[exp])).rows[0]!.id);
  const secret='recording-fixture-key';
  const sessionSecret='recording-fixture-session-header';
  let calls=0,wireFailure=false,finishReason='stop';
  const observed:Array<{body:Record<string,unknown>;response:string;status:number}>=[];
  const server=createServer(async(request,response)=>{
    let text='';
    for await(const chunk of request)text+=chunk;
    calls++;
    const body=JSON.parse(text);
    const usage=calls===1
      ? {prompt_tokens:60,completion_tokens:4,prompt_tokens_details:{cached_tokens:0}}
      : {prompt_tokens:20,completion_tokens:4,prompt_tokens_details:{cached_tokens:16}};
    const message={role:'assistant',content:`fixture response ${secret}`};
    const status=wireFailure?400:200;
    const raw=wireFailure?JSON.stringify({error:{message:`fixture request rejected ${sessionSecret}`}}):body.stream?
      'data: '+JSON.stringify({id:'fixture',model:'local',choices:[{index:0,delta:message,finish_reason:finishReason}]})+
        '\n\ndata: '+JSON.stringify({id:'fixture',choices:[],usage})+'\n\ndata: [DONE]\n\n':
      JSON.stringify({id:'fixture',model:'local',choices:[{index:0,message,finish_reason:finishReason}],usage});
    observed.push({body,response:raw,status});
    response.writeHead(status,{'content-type':body.stream&&!wireFailure?'text/event-stream':'application/json'});
    response.end(raw);
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const address=server.address();
  assert(address&&typeof address!=='string');
  const make=async(streaming:boolean)=>{
    const profile={id:0,name:'record fixture',model:'local',format:'openai',baseURL:`http://127.0.0.1:${address.port}/v1`,
      apiKey:secret,sessionHeaderKey:'x-fixture-session',sessionHeaderValue:sessionSecret,contextWindowK:4,maxTokens:128,streaming};
    const source=await buildModelSource(profile),runtime=source.modelRuntime;
    await runtime.registerNativeProvider(meterProvider(db,runtime.getProvider(source.model.provider)!,profile,
      ()=>({taskID,role:'planner',purpose:'compaction'})));
    return ()=>runtime.completeSimple(source.model,{messages:[
      {role:'system',content:'Local synthetic fixture',timestamp:0,toolsAdded:[{name:'fixture_lookup',description:'local fixture only',parameters:{type:'object',properties:{}}}]},
      {role:'user',content:`Inspect synthetic values ${secret} ${sessionSecret}`,timestamp:1},
    ]});
  };
  const streaming=await make(true);
  const nonStreaming=await make(false);
  const list=async()=> (await app.inject(`/api/llm/records?recorded=true&task=${taskID}&model=local&role=planner`)).json();
  const usagePage=async()=> (await app.inject(`/api/llm/records?recorded=true&task=${taskID}&model=local&role=planner&size=1&include_usage=true`)).json();
  assert.equal((await streaming()).stopReason,'stop');
  assert.equal((await list()).total,0);
  await db.platform().setBool('llm_record',true);
  assert.equal((await streaming()).stopReason,'stop');
  assert.equal((await nonStreaming()).stopReason,'stop');
  const recorded=await usagePage();
  assert.equal(recorded.total,2);
  assert.equal(recorded.records.length,1);
  assert.equal(recorded.usage.calls,3);
  assert.equal(recorded.usage.input_tokens,100);
  assert.equal(recorded.usage.cache_read_tokens,32);
  assert.equal(recorded.usage.cache_hit_rate,0.32,JSON.stringify(recorded.usage));
  assert.equal(recorded.usage.output_tokens,12);
  wireFailure=true;
  assert.equal((await streaming()).stopReason,'error');
  wireFailure=false;
  await db.platform().setBool('llm_record',false);
  assert.equal((await nonStreaming()).stopReason,'stop');
  assert.equal(calls,5);
  const incomplete=(await usagePage()).usage;
  assert.equal(incomplete.calls,5);
  assert.equal(incomplete.unknown_usage_calls,1);
  assert.equal(incomplete.cache_hit_rate,null);
  assert.equal(incomplete.usage_complete,false);
  const records=await list();
  assert.equal(records.total,3);
  assert.deepEqual(records.records.map((record:{status:string})=>record.status),['failed','completed','completed']);
  for(const [index,expected] of [3,2,1].entries()){
    const record=records.records[index];
    assert.equal(record.purpose,'compaction');
    assert.equal(record.profile_name,'record fixture');
    const result=await app.inject(`/api/llm/records/${record.id}`);
    assert.equal(result.headers['cache-control'],'no-store');
    const detail=result.json(),original=observed[expected]!;
    assert(detail.recorded);
    assert.equal(detail.http_status,original.status);
    assert.deepEqual(JSON.parse(detail.raw_request),JSON.parse(JSON.stringify(original.body).replaceAll(secret,'[redacted]').replaceAll(sessionSecret,'[redacted]')));
    assert.match(detail.raw_request,/fixture_lookup/);
    assert.equal(detail.raw_response,original.response.replaceAll(secret,'[redacted]').replaceAll(sessionSecret,'[redacted]'));
    assert(!result.body.includes(secret)&&!result.body.includes(sessionSecret));
  }
  const one=await app.inject({method:'DELETE',url:`/api/llm/records/${records.records[0].id}`});
  assert.equal(one.json().deleted,1);
  const bulk=await app.inject({method:'DELETE',url:`/api/llm/records?task=${taskID}`});
  assert.equal(bulk.json().deleted,2);
  assert.equal((await list()).total,0);
  assert.equal((await db.query('SELECT count(*)::int n FROM llm_usage_ledger WHERE task_id=$1',[taskID])).rows[0]!.n,5);
  assert.equal((await db.query('SELECT count(*)::int n FROM llm_request_attempts WHERE task_id=$1',[taskID])).rows[0]!.n,5);
  await db.platform().setBool('llm_record',true);
  finishReason='length';
  assert.equal((await streaming()).stopReason,'length');
  const truncated=(await db.query(`SELECT status,quality,usage->>'_stop_reason' stop_reason FROM llm_usage_ledger
    WHERE task_id=$1 ORDER BY audit_id DESC LIMIT 1`,[taskID])).rows[0];
  assert.deepEqual(truncated,{status:'failed',quality:'complete',stop_reason:'length'});
  assert.equal((await usagePage()).usage.length_stops,1);
  const deletion=await app.inject({method:'DELETE',url:`/api/tasks/${taskID}`,payload:{delete_llm_records:true}});
  assert.equal(deletion.json().llm_records_deleted,1);
  assert.equal((await list()).total,0);
  assert.equal((await db.query('SELECT count(*)::int n FROM llm_usage_ledger WHERE task_id=$1',[taskID])).rows[0]!.n,6);
});
