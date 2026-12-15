import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import pg from 'pg';
import {defineTool,type ToolDefinition} from '@earendil-works/pi-coding-agent';
import {activityMetadataSQL} from '../db/activity-content.js';
import {runnerActivityMetadata} from '../engine/live-stream.js';
import {Database} from '../db/index.js';
import {postgresDSN} from '../config/index.js';
import {configuredBash,runProgram} from '../config/execution.js';
import {WorkerOperationJournal,migrateOperationJournal,OperationUncertainError,pendingWorkerOperations,resolveOperation} from '../db/operation-journal.js';
import {runContext} from '../tools/context.js';
import {journalTools} from './operation-tools.js';
import {AgentRunner} from './runner.js';
import {buildModelSource} from './providerFromProfile.js';
import {workerReceiptDisposition} from '../engine/worker-outcome.js';

function deferred(){let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};}
const parameters={type:'object',properties:{command:{type:'string'}},required:['command']} as never;
const invoke=(tool:ToolDefinition,id:string,signal:AbortSignal,command='same')=>tool.execute(id,{command},signal,undefined,{} as never);
function cancellable(name:string,started:ReturnType<typeof deferred>,message='partial output\nCommand aborted'){
 return defineTool({name,label:name,description:'Cancellation fixture',parameters,async execute(_id,_args,signal){
  started.resolve();return new Promise<never>((_,reject)=>{
   const abort=()=>reject(['bash','custom_bash'].includes(name)?new Error(message):signal?.reason);
   if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
  });
 }});
}

test('only live uncertain receipts leave the PI outcome intact with an audit warning',()=>{
 const unknown={status:'uncertain'};
 assert.equal(workerReceiptDisposition(undefined,[]),'clear');
 assert.equal(workerReceiptDisposition(undefined,[unknown]),'review');
 assert.equal(workerReceiptDisposition(new Error('independent failure'),[unknown]),'review');
 assert.equal(workerReceiptDisposition(new OperationUncertainError(1),[unknown]),'hold');
 assert.equal(workerReceiptDisposition(undefined,[unknown,{status:'running'}]),'hold');
});

test('Worker steering preserves cancellation receipts without poisoning later calls',{
 skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:60000,
},async t=>{
 const schema='steering_'+randomUUID().replaceAll('-',''),dsn=postgresDSN().dsn;
 const admin=new pg.Client({connectionString:dsn});await admin.connect();await admin.query(`CREATE SCHEMA ${schema}`);
 const db=new Database(new pg.Pool({connectionString:dsn,options:`-c search_path=${schema}`}));
 t.after(async()=>{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
 await db.query(`CREATE TABLE tasks(id BIGINT PRIMARY KEY,exploration_id BIGINT,status TEXT,paused BOOLEAN DEFAULT false,deleted_at TIMESTAMPTZ);
 CREATE TABLE exploration_nodes(id BIGINT PRIMARY KEY,exploration_id BIGINT,state TEXT,owner TEXT);
 CREATE TABLE task_relations(task_id BIGINT,source_task_id BIGINT);
 CREATE TABLE engine_task_leases(task_id BIGINT,expires_at TIMESTAMPTZ);
 CREATE TABLE engine_worker_slots(task_id BIGINT);
 CREATE TABLE tool_output_artifacts(id UUID,task_id BIGINT,conversation_id BIGINT,node_id BIGINT,tool TEXT,tool_call_id TEXT,body TEXT,authorization_hash TEXT);`);
 await migrateOperationJournal(db);
 let sequence=0;
 async function fixture(){
  const id=++sequence;
  await db.query("INSERT INTO tasks(id,exploration_id,status) VALUES($1,$1,'running')",[id]);
  await db.query("INSERT INTO exploration_nodes VALUES($1,$1,'running','work#fixture')",[id]);
  const controller=new AbortController(),ctx=runContext(db,id,id,'worker',{intentID:id,workerName:'work#fixture',signal:controller.signal});
  const journal=new WorkerOperationJournal(ctx);await journal.start();
  return {id,controller,ctx,journal,wrap:journalTools(journal,ctx,new Set(['bash','http_request','write','custom_bash','custom_script']))};
 }
 type StoredOperation={status:string;replayed:boolean;result:{details?:{outcome?:string};content?:{text:string}[]}};
 const rows=async(id:number)=>(await db.query<StoredOperation>('SELECT * FROM worker_operations WHERE intent_id=$1 ORDER BY id',[id])).rows;

 for(const state of ['running','uncertain','volatile'])await t.test(`recovery waits for operator review before opening a model turn (${state})`,async()=>{
  const f=await fixture(),op=await f.journal.begin(state==='volatile'?'shell_open':'fixture','first',{});
  if(state==='volatile')await f.journal.finish(op.id,{content:[{type:'text',text:'{"running":true,"session_id":"fixture"}'}]},false);
  if(state==='uncertain')await f.journal.uncertain(op.id);
  assert.equal((await pendingWorkerOperations(db,f.id,false)).length,state==='volatile'?0:1);
  assert.equal((await pendingWorkerOperations(db,f.id,true)).length,1);
  const resumed=new WorkerOperationJournal(f.ctx);
  await assert.rejects(resumed.start(),error=>error instanceof OperationUncertainError&&error.operationID===op.id);
  assert.equal((await rows(f.id))[0]!.status,'uncertain');
  assert.equal(resumed.recoveryBlocked,true);
  await assert.rejects(f.journal.finish(op.id,{},false),/代次已失效/);
  await assert.rejects(resolveOperation(db,f.id,op.id,'confirmed','fixture','operator'),/已暂停/);
  await db.query('UPDATE tasks SET paused=true WHERE id=$1',[f.id]);
  await resolveOperation(db,f.id,op.id,'confirmed','fixture','operator');
  await db.query('UPDATE tasks SET paused=false WHERE id=$1',[f.id]);
  assert.equal((await pendingWorkerOperations(db,f.id,true)).length,0);
  await new WorkerOperationJournal(f.ctx).start();
  assert.equal((await rows(f.id)).length,1);
 });

 await t.test('host pause fences an uncooperative tool even without SDK cancellation',async()=>{
  const f=await fixture(),started=deferred(),late=deferred();
  let signal:AbortSignal|undefined;
  const tool=f.wrap(defineTool({name:'http_request',label:'Local fixture',description:'No I/O',parameters,
   async execute(_id,_args,stop){signal=stop;started.resolve();await late.promise;return {content:[],details:{}};}
  }));
  const call=invoke(tool,'stalled',new AbortController().signal);
  await started.promise;
  f.controller.abort('pause');
  assert.equal(signal?.aborted,true);
  await assert.rejects(call,/仍未收到工具回执/);
  const [receipt]=await rows(f.id);
  assert.equal(receipt?.status,'uncertain');
  late.resolve();await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(await rows(f.id),[receipt]);
  await assert.rejects(f.journal.begin('http_request','duplicate',{command:'same'}),OperationUncertainError);
 });

 await t.test('explicit correction returns a failed receipt, permits new calls and fences identical replay',async()=>{
  const f=await fixture(),started=deferred(),signal=new AbortController();
  const cancelled=invoke(f.wrap(cancellable('bash',started)),'cancelled',signal.signal);
  await started.promise;f.wrap.interruptForSteering();signal.abort();
  const result=await cancelled;assert.equal(result.isError,true);assert.match(JSON.stringify(result),/partial output/);
  assert.equal((result.details as {outcome:string}).outcome,'steering_cancelled');
  assert.equal(f.journal.recoveryBlocked,false);assert.equal((await rows(f.id))[0]!.status,'returned');
  let executed=0;
  const next=f.wrap(defineTool({name:'bash',label:'bash',description:'Next call',parameters,async execute(){executed++;return {content:[{type:'text',text:'new result'}],details:{}};}}));
  const replay=await invoke(next,'same-input',new AbortController().signal);assert.equal(replay.isError,true);assert.equal(executed,0);
  await invoke(next,'next-input',new AbortController().signal,'different');
  await invoke(next,'poll-again',new AbortController().signal,'different');assert.equal(executed,2);
  const successor=new WorkerOperationJournal(f.ctx);await successor.start();
  const recovered=await invoke(journalTools(successor,f.ctx,new Set(['bash']))(next),'resumed-input',new AbortController().signal);
  assert.equal(recovered.isError,true);assert.equal(executed,2);
  assert.equal((await rows(f.id)).some(r=>r.status==='uncertain'),false);
 });

 await t.test('parallel MCP cancellations retain provenance and allow subsequent execution',async()=>{
  const f=await fixture(),a=deferred(),b=deferred(),controller=new AbortController();
  const calls=[invoke(f.wrap(cancellable('mcp__fixture__a',a)),'a',controller.signal),invoke(f.wrap(cancellable('mcp__fixture__b',b)),'b',controller.signal)];
  await Promise.all([a.promise,b.promise]);f.wrap.interruptForSteering();controller.abort();
  assert((await Promise.all(calls)).every(r=>r.isError));
  const next=await f.journal.begin('bash','next',{command:'inspect'});await f.journal.finish(next.id,{content:[]},false);
  assert((await rows(f.id)).every(r=>r.status==='returned'));
 });

 await t.test('custom Bash names and script subprocesses return cancellation receipts',async()=>{
  for(const name of ['custom_bash','custom_script']){
   const f=await fixture(),started=deferred(),controller=new AbortController();
   const tool=name==='custom_bash'?cancellable(name,started):defineTool({name,label:name,description:'Local script fixture',parameters,
    async execute(_id,_args,signal){
     await runProgram(process.execPath,['-e',"console.log('ready');setTimeout(()=>{},30000)"],{cwd:tmpdir(),signal,onData:()=>started.resolve()});
     throw new Error('Unexpected subprocess completion');
    }});
   const call=invoke(f.wrap(tool),'custom',controller.signal);await started.promise;f.wrap.interruptForSteering();controller.abort();
   assert.equal((await call).isError,true);assert.equal((await rows(f.id))[0]!.status,'returned');
   assert.notEqual((await f.journal.begin('bash','next',{command:'inspect'})).id,undefined);
  }
 });

 await t.test('large cancelled output retains its replay fence when stored out of line',async()=>{
  const f=await fixture(),started=deferred(),controller=new AbortController();
  const call=invoke(f.wrap(cancellable('bash',started,'x'.repeat(70000)+'\nCommand aborted')),'large',controller.signal);
  await started.promise;f.wrap.interruptForSteering();controller.abort();await call;
  const stored=(await rows(f.id))[0]!;assert.equal(stored.result.details?.outcome,'steering_cancelled');
  assert.match(stored.result.content![0]!.text,/output:/);
  assert.notEqual((await f.journal.begin('bash','repeat',{command:'same'})).replay,undefined);
  assert.equal(Number((await db.query('SELECT count(*) FROM tool_output_artifacts')).rows[0]!.count),1);
 });

 for(const mode of ['ordinary_abort','task_stop','unrelated_error','receipt_failure'] as const)await t.test(`${mode} remains uncertain and blocks new operations`,async()=>{
  const f=await fixture(),started=deferred(),controller=new AbortController();
  const tool=mode==='unrelated_error'?defineTool({name:'bash',label:'bash',description:'Failure',parameters,async execute(_id,_args,signal){
   started.resolve();return new Promise<never>((_,reject)=>signal?.addEventListener('abort',()=>reject(new Error('connection lost without a receipt')),{once:true}));
  }}):cancellable('bash',started);
  if(mode==='receipt_failure')f.journal.finish=async()=>{throw new Error('fixture receipt write failed');};
  const result=assert.rejects(invoke(f.wrap(tool),'cancel',controller.signal),mode==='receipt_failure'?/保存结果时失败/:/实际执行结果未知/);
  await started.promise;
  if(mode!=='ordinary_abort')f.wrap.interruptForSteering();
  if(mode==='task_stop')f.controller.abort('pause');
  controller.abort();await result;
  assert.equal((await rows(f.id))[0]!.status,'uncertain');
  await assert.rejects(f.journal.begin('http_request','later',{url:'http://example.test'}),OperationUncertainError);
 });

 await t.test('failed receipt persistence is reported to PI without inventing a successful return',async()=>{
  const f=await fixture();
  f.journal.finish=async()=>{throw new Error('fixture receipt write failed');};
  const tool=f.wrap(defineTool({name:'custom_script',label:'Local',description:'No I/O',parameters,
   async execute(){return {content:[{type:'text',text:'unconfirmed'}],details:{}};}}));
  const result=await invoke(tool,'missing-write',new AbortController().signal);
  assert.equal(result.isError,true);
  assert.match(JSON.stringify(result.content),/保存结果时失败/);
  const pending=await pendingWorkerOperations(db,f.id,false);
  assert.equal(workerReceiptDisposition(undefined,pending),'review');
  assert.deepEqual(result.details,{outcome:'operation_uncertain',operation_id:Number(pending[0]?.id),
   phase:'receipt_persistence',reason:'receipt_error',side_effects:'unknown',automatic_retry:false});
  await assert.rejects(f.journal.begin('write','another',{}),OperationUncertainError);
 });

 await t.test('PI records one missing receipt and can read local notes and summarize without replay',{timeout:15000},async()=>{
  const f=await fixture(),dir=mkdtempSync(path.join(tmpdir(),'fate-receipt-'));
  let calls=0,reads=0;
  const requests:unknown[]=[];
  const activity:unknown[]=[];
  const server=createServer(async(req,res)=>{
   const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk);
   requests.push(JSON.parse(Buffer.concat(chunks).toString()));
   const name=['custom_script','read_fixture'][requests.length-1];
   const message=name?{role:'assistant',content:null,tool_calls:[{id:'call-'+requests.length,type:'function',
    function:{name,arguments:JSON.stringify({command:'local-test'})}}]}:{role:'assistant',content:'已核对已有记录，原操作结果未知。'};
   res.setHeader('Content-Type','application/json');
   res.end(JSON.stringify({id:'receipt-fixture',object:'chat.completion',created:0,model:'fixture',
    choices:[{index:0,message,finish_reason:name?'tool_calls':'stop'}],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
  const source=await buildModelSource({id:123,name:'fixture',model:'fixture',baseURL:base+'/v1',apiKey:'test',contextWindowK:32,maxTokens:2048,format:'openai',streaming:false});
  const missing=defineTool({name:'custom_script',label:'Missing',description:'No I/O',parameters,async execute(){calls++;throw new Error('fixture missing receipt');}});
  const read=defineTool({name:'read_fixture',label:'Read',description:'Local notes',parameters,async execute(){
   reads++;return {content:[{type:'text',text:'existing-note'}],details:{}};
  }});
  const runner=await AgentRunner.create({...source,cwd:dir,agentDir:dir,inMemory:true,nativeMinimal:true,stopOnFinalResponse:true,
   systemPrompt:'Fixture',maxTurns:5,maxDurationMs:10000,signal:f.controller.signal,
   onActivity:a=>{if(a.kind==='tool_end')activity.push(runnerActivityMetadata(a));},
   toolAllowlist:[missing.name,read.name],customTools:[missing,read],wrapExecutionTool:f.wrap});
  try{
   const result=await runner.prompt('Review fixture');
   assert.equal(result.stopReason,'completed');assert.match(result.lastAssistantText??'',/已核对/);
   assert.equal(calls,1);assert.equal(reads,1);assert.equal(requests.length,3);
   assert.match(JSON.stringify(requests[1]),/fixture missing receipt/);assert.match(JSON.stringify(requests[2]),/existing-note/);
   const receipts=runner.sessionEntries.flatMap(e=>e.type==='message'&&e.message.role==='toolResult'&&e.message.toolCallId==='call-1'?[e.message]:[]);
   assert.equal(receipts.length,1);assert.equal(receipts[0]?.isError,true);
   assert.equal((receipts[0]?.details as {outcome:string})?.outcome,'operation_uncertain');
   const operations=await rows(f.id);
   assert.equal(operations.length,1);assert.equal(operations[0]?.status,'uncertain');
   assert.equal(workerReceiptDisposition(undefined,operations),'review');
   assert.match(JSON.stringify(activity[0]),/"tool_receipt":\{"outcome":"operation_uncertain"/);
   const long={...activity[0] as object,execution_stop:{reason:'basis_changed',summary:'x'.repeat(9000),
     diagnostic:{title:'依据已变化',detail:'v1 → v2'}}};
   const projection=(await db.query('SELECT '+activityMetadataSQL('m')+' preview FROM (SELECT $1::jsonb m) fixture',[JSON.stringify(long)])).rows[0]!.preview;
   assert.equal(projection.execution_stop.diagnostic.detail,'v1 → v2');
   assert.equal(projection.tool_receipt.phase,'tool_execution');
   assert.equal(projection.execution_stop.summary.length,2000);
   await assert.rejects(f.journal.begin(missing.name,'second',{command:'local-test'}),OperationUncertainError);
  }finally{await runner.abort();await runner.dispose();}
 });

 await t.test('PI runner continues native Bash, HTTP and registered MCP tools through two immediate corrections',{timeout:30000},async()=>{
  const f=await fixture(),dir=mkdtempSync(path.join(tmpdir(),'fate-steering-')),bashStarted=deferred(),httpStarted=deferred();
  writeFileSync(path.join(dir,'wait.cjs'),"require('node:fs').appendFileSync('starts','1');console.log('before-correction');setTimeout(()=>console.log('must-not-run'),30000)");
  writeFileSync(path.join(dir,'next.cjs'),"console.log('continued-bash')");
  const requests:unknown[]=[];let mcpCalls=0;
  const server=createServer(async(req,res)=>{
   if(req.url==='/slow'){httpStarted.resolve();return;}
   if(req.url==='/ok'){res.end('continued-http');return;}
   const chunks:Buffer[]=[];for await(const c of req)chunks.push(c);requests.push(JSON.parse(Buffer.concat(chunks).toString()));
   const calls=[['bash',{command:'node wait.cjs'}],['bash',{command:'node next.cjs'}],['http_request',{url:base+'/slow'}],
    ['mcp__fixture__probe',{command:'inspect'}],['http_request',{url:base+'/ok'}],['bash',{command:'node wait.cjs'}],['bash',{command:'node next.cjs'}]] as const;
   const call=calls[requests.length-1];const message=call?{role:'assistant',content:null,tool_calls:[{id:'call-'+requests.length,type:'function',function:{name:call[0],arguments:JSON.stringify(call[1])}}]}:{role:'assistant',content:'Continuation complete'};
   res.setHeader('Content-Type','application/json');res.end(JSON.stringify({id:'steering-fixture',object:'chat.completion',created:0,model:'fixture',choices:[{index:0,message,finish_reason:call?'tool_calls':'stop'}],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
  const source=await buildModelSource({id:123,name:'fixture',model:'fixture',baseURL:base+'/v1',apiKey:'test',contextWindowK:32,maxTokens:2048,format:'openai',streaming:false});
  const bash=await configuredBash({platform:()=>({getSetting:async()=> 'auto'})} as unknown as Database,dir,{});
  const observed={...bash,async execute(...args:Parameters<ToolDefinition['execute']>){
   const update=args[3];args[3]=value=>{if(JSON.stringify(value).includes('before-correction'))bashStarted.resolve();update?.(value);};return bash.execute(...args);
  }};
  const http=defineTool({name:'http_request',label:'HTTP',description:'Loopback fixture only',parameters:{type:'object',properties:{url:{type:'string'}},required:['url']} as never,async execute(_id,args: {url:string},signal){
   const response=await fetch(args.url,{signal});return {content:[{type:'text',text:await response.text()}],details:{}};
  }});
  const runner=await AgentRunner.create({...source,cwd:dir,agentDir:dir,inMemory:true,nativeMinimal:true,stopOnFinalResponse:true,
   systemPrompt:'Fixture',maxTurns:12,maxDurationMs:20000,signal:f.controller.signal,toolAllowlist:['bash','http_request','mcp__fixture__probe'],
   customTools:[observed,http],wrapExecutionTool:f.wrap,onSteeringInterrupt:()=>f.wrap.interruptForSteering(),
   extensionFactories:[api=>api.registerTool(defineTool({name:'mcp__fixture__probe',label:'MCP',description:'Registered fixture',parameters,async execute(){mcpCalls++;return {content:[{type:'text',text:'continued-mcp'}],details:{}};}}))],
  });
  let run:ReturnType<AgentRunner['prompt']>|undefined;
  try{
   run=runner.prompt('Start fixture');await bashStarted.promise;assert.equal(await runner.steer('Stop waiting and continue'),'queued');
   await httpStarted.promise;assert.equal(await runner.steer('Cancel this wait and inspect new state'),'queued');
   const result=await run;assert.equal(result.stopReason,'completed');assert.equal(result.aborted,false);assert.equal(mcpCalls,1);
   assert.equal(requests.length,8);assert.match(JSON.stringify(requests[1]),/before-correction/);assert.match(JSON.stringify(requests[1]),/已因纠偏取消/);
   assert.match(JSON.stringify(requests[4]),/continued-mcp/);assert.match(JSON.stringify(requests[5]),/continued-http/);
   assert.equal(readFileSync(path.join(dir,'starts'),'utf8'),'1');
   const operations=await rows(f.id);assert(operations.every(r=>r.status==='returned'));assert.equal(operations.filter(r=>r.replayed).length,1);
   assert.equal(operations.filter(r=>!r.replayed&&r.result?.details?.outcome==='steering_cancelled').length,2);
  }finally{await runner.abort();await run?.catch(()=>{});await runner.dispose();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(dir,{recursive:true,force:true});}
 });
});
