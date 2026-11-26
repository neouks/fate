import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fauxProvider,fauxAssistantMessage,fauxToolCall,validateToolArguments} from '@earendil-works/pi-ai';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {openDatabase} from '../db/index.js';
import {hintTool} from './hints.js';
import {runContext} from './context.js';
import {priorityHintContext} from '../agent/priority-hints.js';
import {buildGraphOverview} from './overview.js';
import {pendingPlannerWakeups,newPriorityHints} from '../engine/planner-wakeup.js';
import {PriorityHintListener} from '../engine/priority-hint-listener.js';
import {Engine,defaultEngineConfig} from '../engine/engine.js';
import {configureAgentEnv,runWorkerIntent,runMainChat} from '../agent/roles.js';
import {previewRoleTools} from '../agent/tool-catalog.js';

const dsn=process.env.TEST_PRIORITY_HINTS_DSN;
test('priority hint delivery is durable, scoped and wakes the native planner',{skip:!dsn&&'requires isolated PostgreSQL',timeout:120_000},async t=>{
 assert.match(new URL(dsn!).pathname,/^\/test_[a-z0-9_]+$/);process.env.SERIES_PG_DSN=dsn;
 const db=await openDatabase(),dir=await mkdtemp(join(tmpdir(),'priority-hints-'));
 await mkdir(join(dir,'skills'));configureAgentEnv({skillsDir:join(dir,'skills')});
 const runtime=await ModelRuntime.create({authPath:join(dir,'auth.json'),modelsPath:join(dir,'models.json'),refreshOnCreate:false});
 const faux=fauxProvider({provider:'priority-hint-fixture'});runtime.registerNativeProvider(faux.provider);
 const engines:Engine[]=[];
 t.after(async()=>{for(const engine of engines)await engine.shutdown();await db.close();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
 const fixture=async()=>{
  const exp=await db.createExploration('hint fixture','local fixture');
  const task=Number((await db.query("INSERT INTO tasks(description,goal,exploration_id,status) VALUES('fixture','fixture',$1,'running') RETURNING id",[exp])).rows[0]!.id);
  await db.exploration(exp).addGoal({text:'核验本地夹具'},'user');return {task,exp};
 };
 const invoke=async(tool:ReturnType<typeof hintTool>,args:Record<string,unknown>,id='hint-call')=>{
  const result=await tool.execute(id,validateToolArguments(tool,{type:'toolCall',id,name:tool.name,arguments:args}),undefined,undefined,{} as never);
  return {error:result.isError===true,body:JSON.parse((result.content[0] as {text:string}).text)};
 };
 const until=async(check:()=>boolean|Promise<boolean>,timeout=10000)=>{
  const end=Date.now()+timeout;while(Date.now()<end){if(await check())return;await delay(20);}assert.fail('fixture did not reach expected state');
 };

 await t.test('node, event and commit notification are atomic; concurrent retry creates one hint',async()=>{
  const f=await fixture(),notifications:number[]=[];
  const listener=new PriorityHintListener(db,id=>notifications.push(id));await listener.start();
  try{
   let local=0;const checks:Promise<unknown>[]=[];
   const ctx=runContext(db,f.task,f.exp,'mainagent',{hooks:{platform:{notify:(id:number,_trigger?:string,options?:{priority?:boolean})=>{
    assert.equal(id,f.task);assert.equal(options?.priority,true);local++;
    checks.push(db.query("SELECT 1 FROM blackboard_wakeups WHERE exploration_id=$1 AND kind='priority_hint'",[f.exp]).then(r=>assert.equal(r.rowCount,1)));
   }} as never}});
   const tool=hintTool(ctx),args={message:'原文😀'.repeat(200)};
   const results=await Promise.all([invoke(tool,args),invoke(tool,args)]);
   assert(results.every(r=>!r.error));assert.equal(results[0]!.body.node_id,results[1]!.body.node_id);
   assert.equal(results.filter(r=>r.body.replayed).length,1);assert.equal(local,2);await Promise.all(checks);
   await until(()=>notifications.includes(f.task));assert.equal(notifications.filter(id=>id===f.task).length,1);
   assert.equal((await invoke(tool,{message:'changed'},'hint-call')).error,true);
   const before=(await db.query("SELECT count(*) FROM exploration_nodes WHERE exploration_id=$1 AND kind='hint'",[f.exp])).rows[0]!.count;
   await db.query(`CREATE FUNCTION reject_test_hint() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.kind='priority_hint' THEN RAISE EXCEPTION 'synthetic inbox failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_test_hint BEFORE INSERT ON blackboard_wakeups FOR EACH ROW EXECUTE FUNCTION reject_test_hint()`);
   try{const failed=await invoke(tool,{message:'must roll back'},'rollback');assert.equal(failed.error,true);assert.match(failed.body.error,/synthetic inbox failure/);}
   finally{await db.query('DROP TRIGGER reject_test_hint ON blackboard_wakeups; DROP FUNCTION reject_test_hint()');}
   assert.equal((await db.query("SELECT count(*) FROM exploration_nodes WHERE exploration_id=$1 AND kind='hint'",[f.exp])).rows[0]!.count,before);
   assert.equal(local,2);
  }finally{await listener.close();}
 });

 await t.test('Main and Planner catalogs expose add_hint and preserve scoped full text and overflow reads',async()=>{
  const f=await fixture(),foreign=await fixture(),store=db.exploration(f.exp);
  const a=await store.addNode('intent',{summary:'A'},0,'open','user',[]),b=await store.addNode('intent',{summary:'B'},0,'open','user',[]);
  const other=await db.exploration(foreign.exp).addNode('intent',{summary:'foreign'},0,'open','user',[]);
  const main=runContext(db,f.task,f.exp,'mainagent'),tool=hintTool(main);
  for(const role of ['mainagent','planner']){
   const catalog=await previewRoleTools(db,role);assert(catalog.resident.includes('add_hint')||catalog.deferred.includes('add_hint'));
   assert.match(catalog.descriptions.add_hint!,/高优先级/);
  }
  assert.equal((await invoke(tool,{message:'foreign',intent_ids:[other]},'foreign')).error,true);
  assert.equal((await invoke(hintTool(main,'add_task_hint'),{task_id:foreign.task,message:'foreign'},'foreign-task')).error,true);
  const message='完整中文😀'.repeat(100)+'末尾保留';
  const saved=await invoke(tool,{message,intent_ids:[a]},'targeted');assert.equal(saved.error,false);
  assert((await priorityHintContext(runContext(db,f.task,f.exp,'worker',{intentID:a}))).includes(message));
  assert.equal(await priorityHintContext(runContext(db,f.task,f.exp,'worker',{intentID:b})),'');
  assert((await priorityHintContext(runContext(db,f.task,f.exp,'planner'))).includes(message));
  for(let i=0;i<12;i++)await store.addNode('hint',{text:'consumed'},0,'consumed','fixture',[]);
  const overview=await buildGraphOverview(main);assert((overview.active_hints as any[]).some(h=>h.id===saved.body.node_id));
  assert((overview.active_hints as any[]).every(h=>h.preview&&h.read));
  for(let i=0;i<5;i++)assert.equal((await invoke(tool,{message:'字'.repeat(4000)},'long-'+i)).error,false);
  const context=await priorityHintContext(runContext(db,f.task,f.exp,'worker',{intentID:a}));
  const payload=JSON.parse(context.slice(context.indexOf('{')));
  assert(payload.messages.some((m:any)=>m.truncated&&m.read.items[0].field==='/payload/text'));
  const allText=payload.messages.map((m:any)=>m.text).join('');assert.equal(Array.from(allText).length,12000);
 });

 await t.test('paused Main can save a native add_hint without admitting work',async()=>{
  const f=await fixture();await db.tasks().applyTaskPause(f.task);
  await db.platform().setSetting('agent_tool_loading_v1:mainagent',JSON.stringify({add_hint:'resident'}));
  let replies=0;
  faux.setResponses([fauxAssistantMessage([fauxToolCall('add_hint',{message:'暂停任务保留的信息'})]),context=>{
   const result=(context.messages as any[]).filter(m=>m.role==='toolResult').at(-1);
   assert(result);assert.notEqual(result.isError,true);replies++;
   return fauxAssistantMessage('提示已保存，任务保持暂停。');
  }]);
  const result=await runMainChat({db,taskID:f.task,expID:f.exp,goal:'fixture',model:{modelRuntime:runtime,model:faux.getModel()},
   dataDir:dir,hooks:{},message:'保存提示',maxTurns:4,onActivity:()=>{}});
  assert.equal(result.aborted,false);assert.equal(replies,1);assert.equal((await db.tasks().getTask(f.task))!.paused,true);
  assert.equal((await db.query("SELECT count(*) FROM exploration_nodes WHERE exploration_id=$1 AND kind='intent'",[f.exp])).rows[0]!.count,'0');
 });

 await t.test('priority inbox outranks a burst and each message bypasses backoff only once',async()=>{
  const f=await fixture();
  await db.query("INSERT INTO blackboard_wakeups(exploration_id,event_key,kind) SELECT $1,'burst:'||i,'assets_changed' FROM generate_series(1,80) i",[f.exp]);
  const saved=await invoke(hintTool(runContext(db,f.task,f.exp,'planner')),{message:'urgent'},'priority');
  const events=await pendingPlannerWakeups(db,f.exp);assert.equal(Number(events[0]!.node_id),saved.body.node_id);
  const attempted=new Set<number>();const fresh=newPriorityHints(events,attempted);assert.equal(fresh.length,1);
  for(const event of fresh)attempted.add(Number(event.id));assert.equal(newPriorityHints(events,attempted).length,0);
 });

 await t.test('running Worker sees new Planner information at the next native model boundary',async()=>{
  const f=await fixture(),store=db.exploration(f.exp),id=await store.addNode('intent',{summary:'read local fixture'},0,'running','user',[]);
  await db.query("UPDATE exploration_nodes SET owner='work#hint' WHERE id=$1",[id]);
  const planner=hintTool(runContext(db,f.task,f.exp,'planner'));let calls=0;
  faux.setResponses([async()=>{
   calls++;assert.equal((await invoke(planner,{message:'立即优先核对新信息😀',intent_ids:[id]},'worker-live')).error,false);
   return fauxAssistantMessage([fauxToolCall('context_get',{items:[{ref:'node:'+id,view:'summary'}]})]);
  },context=>{
   calls++;const text=JSON.stringify(context.messages);assert.match(text,/高优先级提示与信息/);assert.match(text,/立即优先核对新信息😀/);
   return fauxAssistantMessage('已处理该信息，结束本地夹具。');
  }]);
  const result=await runWorkerIntent({db,taskID:f.task,expID:f.exp,intent:(await store.getNode(id))!,workerName:'work#hint',
   model:{modelRuntime:runtime,model:faux.getModel()},dataDir:dir,hooks:{},maxTurns:5,maxDurationMs:20000,signal:new AbortController().signal,onActivity:()=>{}});
  assert.equal(result.aborted,false);assert.equal(calls,2);
 });

 await t.test('idle Planner wakes across connections without heartbeat/debounce; paused task stays paused',async()=>{
  const f=await fixture();let requests=0,resolutions=0,failNext=false;const messages:string[]=[];
  faux.setResponses(Array.from({length:20},()=>(context:{messages:unknown[]})=>{requests++;messages.push(JSON.stringify(context.messages));return fauxAssistantMessage('缺少合成输入，等待用户补充。');}));
  const engine=new Engine(db,{...defaultEngineConfig(),debounceMs:3000,heartbeatMs:600000},async()=>{resolutions++;if(failNext){failNext=false;throw new Error('synthetic model failure');}return {modelRuntime:runtime,model:faux.getModel()};},dir);engines.push(engine);
  await engine.run(f.task);await until(()=>requests>0&&!(engine as any).rt(f.task).plannerReserved);
  const before=requests,start=Date.now();
  // No local Engine hook: only the committed PostgreSQL notification can wake it promptly.
  await invoke(hintTool(runContext(db,f.task,f.exp,'mainagent')),{message:'唤醒新的高优先级消息'},'engine-wakeup');
  await until(()=>requests>before,2500);assert(Date.now()-start<3000);
  assert(messages.at(-1)!.includes('唤醒新的高优先级消息'));
  await until(()=>!(engine as any).rt(f.task).plannerReserved);
  const beforeFailure=resolutions;failNext=true;
  await invoke(hintTool(runContext(db,f.task,f.exp,'mainagent')),{message:'一次提前重试'},'backoff-1');
  await until(()=>resolutions>beforeFailure&&!(engine as any).rt(f.task).plannerReserved);
  const failedCount=resolutions;engine.notify(f.task,undefined,{priority:true});await delay(200);
  assert.equal(resolutions,failedCount,'same event cannot repeatedly bypass failure backoff');
  await invoke(hintTool(runContext(db,f.task,f.exp,'mainagent')),{message:'新的纠错信息允许重新规划'},'backoff-2');
  await until(()=>resolutions>failedCount,2500);
  await until(()=>!(engine as any).rt(f.task).plannerReserved);
  await db.tasks().applyTaskPause(f.task);await engine.pause(f.task);
  const paused=requests;
  await invoke(hintTool(runContext(db,f.task,f.exp,'mainagent')),{message:'暂停期间保留'},'paused');
  await delay(200);assert.equal(requests,paused);assert.equal((await db.tasks().getTask(f.task))!.paused,true);
  assert((await pendingPlannerWakeups(db,f.exp)).some(e=>e.kind==='priority_hint'));
  await engine.shutdown();
 });
});
