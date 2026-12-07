import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import type {Database} from '../../db/index.js';
import {conversationToolCalls,registerConversationToolCallRoutes,toolCallQuery} from './conversation-tool-calls.js';

test('tool-call query rejects malformed and unbounded filters',()=>{
 for(const q of [{type:'evil'},{status:'other'},{limit:0},{limit:101},{limit:1.5},{cursor:'abc'},{cursor:'1:2'},{cursor:'9999999999999999999:1'},{q:'x'.repeat(201)}])assert.throws(()=>toolCallQuery(q));
 assert.equal(toolCallQuery({q:'  bash  '}).query,'bash');
});

test('tool-call route verifies conversation visibility before querying logs',async t=>{
 let queries=0;const app=Fastify();t.after(()=>app.close());
 app.decorate('db',{query:async()=>{queries++;return {rowCount:0,rows:[]};}} as unknown as Database);
 registerConversationToolCallRoutes(app);
 assert.equal((await app.inject('/api/conversations/1/tool-calls')).statusCode,404);assert.equal(queries,1);
 assert.equal((await app.inject('/api/conversations/no/tool-calls')).statusCode,400);assert.equal(queries,1);
});

test('PostgreSQL tool calls pair native and legacy records, search full content and paginate safely',
 {skip:process.env.FATE_TEST_POSTGRES!=='1'},async()=>{
 const {default:pg}=await import('pg');const {postgresDSN}=await import('../../config/index.js');
 const client=new pg.Client({connectionString:postgresDSN().dsn});await client.connect();
 try{
  await client.query(`BEGIN;
   CREATE TEMP TABLE conversation_activities(id bigserial PRIMARY KEY,conversation_id bigint,worker text,kind text,tool text,tool_use_id text,is_error boolean DEFAULT false,summary text,detail text,metadata jsonb,created_at timestamptz DEFAULT now());
   CREATE TEMP TABLE conversation_runs(id bigint,conversation_id bigint,status text,turn_id text);
   CREATE TEMP TABLE tools(key text PRIMARY KEY,system boolean,kind text);
   INSERT INTO tools VALUES('bash',true,'builtin'),('read',true,'builtin'),('write',true,'builtin'),('MyTool',false,'bash');
   INSERT INTO conversation_runs VALUES(1,1,'completed','old'),(2,1,'running','active');`);
  const db={query:(sql:string,args:unknown[])=>client.query(sql,args)} as unknown as Database;
  const add=async(name:string,kind:string,call:string,turn:string,detail='',error=false,native?:string,cid=1)=>Number((await client.query(
   `INSERT INTO conversation_activities(conversation_id,worker,kind,tool,tool_use_id,is_error,detail,metadata) VALUES($1,'assistant',$2,$3,$4,$5,$6,$7) RETURNING id`,
   [cid,kind,name,call,error,detail,JSON.stringify({turn_id:turn,...(native?{native_event:{runtime_id:turn,call_key:native}}:{})})])).rows[0].id);
  const first=await add('bash','tool_use','same','old','{"command":"echo hello"}');
  await add('bash','tool_result','same','old','x'.repeat(9000)+'needleAtEnd');
  await add('bash','tool_use','same','active','{}');
  await add('read','tool_use','read1','old','{}');
  await add('write','tool_result','orphan','old','orphan result');
  await add('MyTool','tool_use','custom','old','{}',false,'native1');
  await add('MyTool','tool_use','custom','old','{}',false,'native1');
  await add('MyTool','tool_result','custom','old','error 100%',true,'native1');
  await add('mcp__srv__tool','tool_use','mcp','old');
  await add('DeletedTool','tool_use','gone','old');
  await add('OtherConversation','tool_use','foreign','old','needleAtEnd',false,undefined,2);
  const all=await conversationToolCalls(db,1,toolCallQuery({}));assert.equal(all.items.length,7);
  assert.equal(all.items.find(r=>r.id===first)!.status,'success');
  assert.equal(all.items.filter(r=>r.name==='bash').length,2);
  assert.equal(all.items.find(r=>r.name==='read')!.status,'missing');
  assert.equal(all.items.find(r=>r.name==='write')!.status,'missing');
  assert.equal(all.items.find(r=>r.name==='MyTool')!.status,'failed');
  assert.equal(all.items.find(r=>r.name==='MyTool')!.type,'custom');
  assert.equal(all.items.find(r=>r.name==='mcp__srv__tool')!.type,'mcp');
  assert.equal(all.items.find(r=>r.name==='DeletedTool')!.type,'unknown');
  assert.equal((await conversationToolCalls(db,1,toolCallQuery({status:'running'}))).items.length,1);
  assert.equal((await conversationToolCalls(db,1,toolCallQuery({q:'needleAtEnd'}))).items[0]!.id,first);
  assert.equal((await conversationToolCalls(db,1,toolCallQuery({q:'%'}))).items.length,1,'percent is literal');
  assert.equal((await conversationToolCalls(db,1,toolCallQuery({type:'custom',status:'failed'}))).items.length,1);
  const page1=await conversationToolCalls(db,1,toolCallQuery({limit:2}));
  await add('late','tool_use','late','old');
  let cursor=page1.next_cursor;const ids=page1.items.map(r=>r.id);
  while(cursor){const p=await conversationToolCalls(db,1,toolCallQuery({limit:2,cursor}));ids.push(...p.items.map(r=>r.id));cursor=p.next_cursor;}
  assert.deepEqual(ids,all.items.map(r=>r.id));
 }finally{await client.query('ROLLBACK');await client.end();}
});
