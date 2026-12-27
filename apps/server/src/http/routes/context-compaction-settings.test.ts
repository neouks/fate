import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type {Database} from '../../db/index.js';
import {registerConfigRoutes} from './config.js';
import {INITIAL_SETTINGS} from '../../db/initial-defaults.js';

test('compaction defaults to disabled, validates booleans and round-trips without changing thresholds',async t=>{
  const values=new Map<string,string>([['planner_context_budget_tokens','64000'],['worker_context_budget_tokens','90000']]);
  const platform={
    getSetting:async(key:string)=>values.get(key)??null,
    setSetting:async(key:string,value:string)=>{values.set(key,value);},
    getBool:async(key:string,fallback:boolean)=>values.has(key)?values.get(key)==='true':fallback,
    workers:async()=>3,
  };
  const db={pool:{},platform:()=>platform,transaction:async(fn:(tx:unknown)=>Promise<unknown>)=>fn(db)} as unknown as Database;
  const app=Fastify();app.decorate('db',db);registerConfigRoutes(app);
  t.after(()=>app.close());
  const get=()=>app.inject({method:'GET',url:'/api/settings'});
  let response=await get();assert.equal(response.statusCode,200,response.body);
  assert.equal(response.json().context_compaction_disabled,true);
  assert.equal(INITIAL_SETTINGS.context_compaction_disabled,'true');
  for(const value of ['true',1,null,{}]){
    response=await app.inject({method:'PUT',url:'/api/settings',payload:{context_compaction_disabled:value,planner_context_budget_tokens:100000}});
    assert.equal(response.statusCode,400,response.body);
    assert.equal(values.get('planner_context_budget_tokens'),'64000');
    assert.equal(values.has('context_compaction_disabled'),false);
  }
  for(const [raw,expected] of [['malformed',true],['0',false],['1',true]] as const){
    values.set('context_compaction_disabled',raw);
    assert.equal((await get()).json().context_compaction_disabled,expected);
  }
  for(const disabled of [true,false]){
    response=await app.inject({method:'PUT',url:'/api/settings',payload:{context_compaction_disabled:disabled}});
    assert.equal(response.statusCode,200,response.body);
    assert.equal(response.json().context_compaction_disabled,disabled);
    const settings=(await get()).json();
    assert.equal(settings.context_compaction_disabled,disabled);
    assert.equal(settings.planner_context_budget_tokens,64000);
    assert.equal(settings.worker_context_budget_tokens,90000);
  }
});

test('manual compaction is blocked for task roles and every standalone agent',async t=>{
  const {registerSessionControls}=await import('./session-controls.js');
  const {PLATFORM_ROLES}=await import('../../pi/platform-policy.js');
  const {mkdtemp,mkdir,writeFile,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const path=await import('node:path');
  const dir=await mkdtemp(path.join(tmpdir(),'fate-compaction-controls-'));
  await mkdir(path.join(dir,'conversations','1'),{recursive:true});
  await writeFile(path.join(dir,'conversations','1','session.jsonl'),'existing history');
  let role='pi';let disabled:boolean|undefined;
  const db={
    platform:()=>({getBool:async(_key:string,fallback:boolean)=>fallback,getSetting:async(key:string)=>key==='context_compaction_disabled'&&disabled!==undefined?String(disabled):null,activeProfile:async()=>null}),
    tasks:()=>({getTask:async()=>({id:1,exploration_id:1})}),
    query:async(sql:string)=>{
      if(sql.startsWith('SELECT c.*'))return {rows:[{id:1,agent_key:role,task_id:null}],rowCount:1};
      if(sql.startsWith('SELECT 1 FROM conversations'))return {rows:[{}],rowCount:1};
      if(sql.startsWith('SELECT id FROM exploration_nodes'))return {rows:[{id:1}],rowCount:1};
      if(sql.includes('MAX(main_seg)'))return {rows:[{n:0}],rowCount:1};
      return {rows:[],rowCount:0};
    },
  } as unknown as Database;
  const app=Fastify();app.decorate('db',db);app.decorate('dataDir',dir);
  app.decorate('engine',{conversations:{assertWritable:async()=>{}}} as never);
  registerSessionControls(app);
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  for(const session of ['plan','intent:1','main:0']){
    const response=await app.inject({method:'POST',url:'/api/tasks/1/session-controls/compact',payload:{session}});
    assert.equal(response.statusCode,409,response.body);assert.match(response.json().message,/取消所有 Agent/);
  }
  for(role of [...PLATFORM_ROLES,'custom-assistant']){
    const read=await app.inject('/api/conversations/1/controls');assert.equal(read.statusCode,200,read.body);
    assert.equal(read.json().can_compact,false);
    const response=await app.inject({method:'POST',url:'/api/conversations/1/controls/compact',payload:{}});
    assert.equal(response.statusCode,409,response.body);assert.match(response.json().message,/取消所有 Agent/);
  }
  disabled=false;
  assert.equal((await app.inject('/api/conversations/1/controls')).json().can_compact,true);
});
