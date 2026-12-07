import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import type {Database} from '../../db/index.js';
import {registerTaskToolCallRoutes} from './task-tool-calls.js';

test('task tool calls isolate roles, segments, Workers and inherited sources in list and detail',
 {skip:process.env.FATE_TEST_POSTGRES!=='1'},async()=>{
 const {default:pg}=await import('pg');const {postgresDSN}=await import('../../config/index.js');
 const db=new pg.Client({connectionString:postgresDSN().dsn});await db.connect();const app=Fastify();
 try{
  await db.query(`BEGIN;
   CREATE TEMP TABLE tasks(id bigint,exploration_id bigint,deleted_at timestamptz,archived_at timestamptz);
   CREATE TEMP TABLE task_relations(task_id bigint,source_task_id bigint);
   CREATE TEMP TABLE exploration_nodes(id bigint,exploration_id bigint,kind text);
   CREATE TEMP TABLE main_sessions(exploration_id bigint,seq int);
   CREATE TEMP TABLE runtime_role_configs(id text,task_id bigint,conversation_id bigint,finished_at timestamptz,expires_at timestamptz);
   CREATE TEMP TABLE tools(key text PRIMARY KEY,system boolean,kind text);
   CREATE TEMP TABLE activity(id bigserial PRIMARY KEY,exploration_id bigint,node_id bigint,main_seg int,worker text,kind text,tool text,tool_use_id text,detail text,summary text,is_error boolean DEFAULT false,metadata jsonb DEFAULT '{}',created_at timestamptz DEFAULT now());
   INSERT INTO tasks(id,exploration_id) VALUES(1,11),(2,22),(3,33);
   INSERT INTO task_relations VALUES(1,2);
   INSERT INTO exploration_nodes VALUES(101,11,'intent'),(102,11,'intent'),(201,22,'intent'),(301,33,'intent');
   INSERT INTO main_sessions VALUES(11,1);
   INSERT INTO tools VALUES('bash',true,'builtin'),('read',true,'builtin'),('Custom',false,'bash');
   INSERT INTO runtime_role_configs VALUES('live-worker',1,NULL,NULL,now()+interval '1 hour');`);
  app.decorate('db',{query:(sql:string,params:unknown[])=>db.query(sql,params)} as unknown as Database);registerTaskToolCallRoutes(app);
  const add=async(exp:number,node:number|null,seg:number|null,worker:string,name:string,runtime='old')=>{
   const m=JSON.stringify({turn_id:runtime,native_event:{runtime_id:runtime,call_key:`${exp}:${node}:${seg}:${name}`}});
   return Number((await db.query(`INSERT INTO activity(exploration_id,node_id,main_seg,worker,kind,tool,tool_use_id,detail,metadata)
    VALUES($1,$2,$3,$4,'tool_use',$5,'reused','{"test":"input"}',$6) RETURNING id`,[exp,node,seg,worker,name,m])).rows[0].id);
  };
  const main0=await add(11,null,0,'mainagent','bash');await add(11,null,1,'mainagent','read');
  await add(11,null,null,'planner','bash');await add(11,null,null,'goals','read');
  const worker=await add(11,101,null,'worker','Custom','live-worker');await add(11,102,null,'worker','bash');
  const source=await add(22,201,null,'worker','read');const foreign=await add(33,301,null,'worker','bash');
  const get=(session:string,task=1,extra='')=>app.inject(`/api/tasks/${task}/tool-calls?${new URLSearchParams({session})}${extra}`);
  const detail=(id:number,session:string)=>app.inject(`/api/tasks/1/tool-calls/${id}?${new URLSearchParams({session,page:'1'})}`);
  const m=(await get('main:0')).json();assert.equal(m.items.length,1);assert.equal(m.items[0].id,main0);
  assert.equal((await get('main:1')).json().items[0].name,'read');assert.equal((await get('main:2')).statusCode,404);
  assert.equal((await get('plan')).json().items.length,2);
  const w=(await get('intent:101')).json();assert.equal(w.items.length,1);assert.equal(w.items[0].id,worker);assert.equal(w.items[0].status,'running');
  assert.equal((await get('intent:101',1,'&type=custom')).json().items.length,1);
  assert.equal((await detail(worker,'main:0')).statusCode,404);assert.equal((await detail(main0,'intent:101')).statusCode,404);
  assert.equal((await detail(foreign,'intent:101')).statusCode,404);
  const inherited=(await get('intent:201')).json();assert.equal(inherited.source_task_id,2);assert.equal(inherited.read_only,true);assert.equal(inherited.items[0].id,source);
  assert.equal((await detail(source,'intent:201')).statusCode,200);
  assert.equal((await get('intent:301')).statusCode,404);assert.equal((await get('main:0',999)).statusCode,404);
  for(const session of ['system','main','main:-1','intent:0','intent:99999999999999999999'])assert.equal((await get(session)).statusCode,400);
  await db.query('DELETE FROM task_relations');assert.equal((await get('intent:201')).statusCode,404);assert.equal((await detail(source,'intent:201')).statusCode,404);
  await db.query('UPDATE runtime_role_configs SET finished_at=now()');assert.equal((await get('intent:101')).json().items[0].status,'missing');
  await db.query('DELETE FROM exploration_nodes WHERE id=101');assert.equal((await get('intent:101')).statusCode,404);
  await db.query('UPDATE tasks SET deleted_at=now() WHERE id=1');assert.equal((await get('plan')).statusCode,404);
 }finally{await app.close();await db.query('ROLLBACK');await db.end();}
});
