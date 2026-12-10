import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import Fastify from 'fastify';
import {postgresDSN} from '../../config/index.js';
import {Database} from '../../db/index.js';
import {registerToolHistoryRoutes} from './tool-call-history.js';
import {withCallContextNames} from '../../db/call-context.js';
import {prepareToolCallStats} from '../../db/tool-call-stats.js';

test('catalog call histories and authorized lazy details',{skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:60_000},async t=>{
 const schema='history_'+randomUUID().replaceAll('-','');
 const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();await admin.query(`CREATE SCHEMA ${schema}`);
 const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema}`}));
 const app=Fastify();app.decorate('db',db);registerToolHistoryRoutes(app);
 t.after(async()=>{await app.close();await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
 await db.query(`CREATE TABLE tools(key TEXT PRIMARY KEY,registration_id TEXT,system BOOLEAN,kind TEXT,exec JSONB);
 CREATE TABLE tasks(id BIGINT,exploration_id BIGINT,deleted_at TIMESTAMPTZ,archived_at TIMESTAMPTZ,name TEXT);
 CREATE TABLE conversations(id BIGINT,task_id BIGINT,title TEXT);
 CREATE TABLE finding_retests(conversation_id BIGINT,finding_id BIGINT);
 CREATE FUNCTION finding_readable(bigint) RETURNS BOOLEAN LANGUAGE sql AS 'SELECT false';
 CREATE FUNCTION exploration_activity_readable(bigint,bigint,jsonb) RETURNS BOOLEAN LANGUAGE sql AS 'SELECT true';
 CREATE TABLE runtime_role_configs(id TEXT,finished_at TIMESTAMPTZ,expires_at TIMESTAMPTZ);
 CREATE TABLE activity(id BIGSERIAL PRIMARY KEY,exploration_id BIGINT,node_id BIGINT,main_seg INT,worker TEXT,kind TEXT,tool TEXT,tool_use_id TEXT,is_error BOOLEAN DEFAULT false,detail TEXT,summary TEXT,metadata JSONB DEFAULT '{}',created_at TIMESTAMPTZ DEFAULT now());
 CREATE TABLE conversation_activities(LIKE activity INCLUDING ALL);ALTER TABLE conversation_activities ADD COLUMN conversation_id BIGINT;
 CREATE TABLE mcp_servers(id BIGINT PRIMARY KEY);
 CREATE TABLE mcp_usage(id BIGSERIAL,server_id BIGINT,tool_name TEXT,agent_key TEXT,task_id BIGINT,intent_id BIGINT,ts TIMESTAMPTZ DEFAULT now());
 INSERT INTO tasks VALUES(1,11,NULL,NULL,'任务一'),(2,22,NULL,NULL,'任务二');
 INSERT INTO conversations VALUES(3,NULL,'独立会话'),(4,2,'任务二的会话');
 INSERT INTO mcp_servers VALUES(7),(8);
 INSERT INTO tools VALUES('bash','builtin',true,'builtin','{}'),('Read','reg-a',false,'bash','{"tool_path":"/tmp/example"}'),('Other','reg-b',false,'bash','{}');
 INSERT INTO runtime_role_configs VALUES('live',NULL,now()+interval '1 hour');`);
 for(const name of ['tool-call-rollups','custom-tool-usage','resource-usage'])await db.query(await readFile(new URL(`../../db/sql/${name}.sql`,import.meta.url),'utf8'));
 await prepareToolCallStats(db);
 const event=async(tool:string,call:string,kind='tool_use',options:{scope?:string;exp?:number;conv?:number;runtime?:string;error?:boolean;detail?:string;custom?:unknown}={})=>{
  const scope=options.scope??'task';
  const metadata={native_event:{runtime_id:options.runtime??'old',call_key:call},...(options.custom?{custom_tool_calls:options.custom}:{})};
  return (await db.query(`INSERT INTO ${scope==='task'?'activity':'conversation_activities'}(${scope==='task'?'exploration_id':'conversation_id'},worker,kind,tool,tool_use_id,is_error,detail,metadata,node_id)
   VALUES($1,'worker',$2,$3,$4,$5,$6,$7,$8) RETURNING id`,[scope==='task'?options.exp??11:options.conv??3,kind,tool,call,options.error??false,options.detail??'{}',JSON.stringify(metadata),scope==='task'?9:null])).rows[0]!.id;
 };
 const get=(url:string)=>app.inject(url);
 const detail=(base:string,id:string,part:string,extra='')=>get(`${base}/content?${new URLSearchParams({call:id,part})}${extra}`);
 await t.test('builtin starts/results deduplicate, paginate and stream full details',async()=>{
  for(let i=0;i<23;i++){await event('bash','b'+i,'tool_use',{detail:JSON.stringify({command:'echo '+i})});await event('bash','b'+i,'tool_result',{error:i===0,detail:i===22?'中文😀'.repeat(4000):'ok'});}
  await event('bash','b22','tool_use'); // same native receipt, one history row
  const url='/api/tools/bash/call-history';const r=await get(url);assert.equal(r.statusCode,200,r.body);assert.equal(r.json().total,23);assert.equal(r.json().items.length,20);
  const page2=await get(url+'?page=2');assert.equal(page2.json().items.length,3);
  const first=r.json().items[0];assert.equal(first.task_id,1);assert.equal(first.task_name,'任务一');assert.equal(first.agent,'worker');assert.equal(first.intent_id,9);
  const input=await detail(url,first.id,'input');assert.equal(input.statusCode,200,input.body);assert.deepEqual(JSON.parse(input.json().detail),{command:'echo 22'});
  const output=await detail(url,first.id,'output');assert.equal(output.statusCode,200,output.body);assert.equal(output.json().has_more,true);assert.equal(Array.from(output.json().detail).length,8192);
  const rest=await detail(url,first.id,'output',`&offset=${output.json().next_offset}&version=${output.json().version}`);assert.equal(rest.statusCode,200);assert.equal(output.json().detail+rest.json().detail,'中文😀'.repeat(4000));
  assert.equal((await get(url+'?status=failed')).json().total,1);assert.equal((await get(url+'?q=worker')).json().total,23);
  assert.equal((await get(url+'?page=-1')).statusCode,400);assert.equal((await detail('/api/tools/Other/call-history',first.id,'input')).statusCode,404);
 });
 await t.test('custom direct/path calls keep registration identity across rename and cleanup',async()=>{
  await event('Read','c1','tool_use',{detail:'{"input":"direct"}'});await event('Read','c1','tool_result',{detail:'direct output'});
  const custom=[{registration_id:'reg-a',name:'Read',via:'command'}];
  await event('bash','c2','tool_use',{scope:'conversation',custom,detail:'{"command":"/tmp/example"}'});await event('bash','c2','tool_result',{scope:'conversation',error:true,detail:'failed command'});
  await db.query("UPDATE tools SET key='Renamed' WHERE key='Read'");
  const url='/api/tools/Renamed/call-history';const calls=await get(url);assert.equal(calls.statusCode,200,calls.body);assert.equal(calls.json().total,2);
  const pathCall=calls.json().items.find((r:{source:string})=>r.source==='command');assert.equal(pathCall.conversation_id,3);assert.equal(pathCall.conversation_title,'独立会话');assert.equal(pathCall.task_name,null);assert.equal(pathCall.outcome,'failed');
  assert.equal((await detail(url,pathCall.id,'input')).json().detail,'{"command":"/tmp/example"}');
  await db.query("DELETE FROM conversation_activities WHERE tool_use_id='c2'");
  const retained=(await get(url)).json().items.find((r:{id:string})=>r.id===pathCall.id);assert.equal(retained.input_ref,null);assert.equal((await detail(url,pathCall.id,'input')).statusCode,404);
  await db.query("UPDATE tools SET registration_id='reg-new' WHERE key='Renamed'");assert.equal((await get(url)).json().total,0);
 });
 await t.test('MCP native/legacy history and forbidden source details',async()=>{
  for(const [call,exp,scope,conv] of [['m1',11,'task',3],['m2',22,'task',3],['m3',11,'conversation',4]] as const){
   await event('mcp__server_lookup',call,'tool_use',{exp,scope,conv,detail:'{"q":"input"}'});await event('mcp__server_lookup',call,'tool_result',{exp,scope,conv,detail:'output'});
   await db.query(`INSERT INTO resource_usage(runtime_id,call_key,kind,resource_name,server_id,operation,tool_call_id,agent_key,turn_id,outcome)
    VALUES('old',$1,'mcp','server',7,'lookup',$1,'planner','turn','succeeded')`,[call]);
  }
  await db.query("INSERT INTO mcp_usage(server_id,tool_name,agent_key) VALUES(7,'legacy_lookup','worker')");
  const url='/api/mcp/7/call-history';const r=await get(url);assert.equal(r.statusCode,200,r.body);assert.equal(r.json().total,4);
  assert.equal((await detail(url,'old:m1','input')).json().detail,'{"q":"input"}');
  assert.equal((await detail('/api/mcp/8/call-history','old:m1','input')).statusCode,404);
  await db.query('UPDATE tasks SET deleted_at=now() WHERE id=2');assert.equal((await detail(url,'old:m2','input')).statusCode,404);assert.equal((await detail(url,'old:m3','input')).statusCode,404);
  const legacy=r.json().items.find((c:{source:string})=>c.source==='legacy');assert.equal((await detail(url,legacy.id,'input')).statusCode,404);
 });
 await t.test('context names resolve current titles without exposing deleted or restricted sources',async()=>{
  const rows=[{task_id:1},{conversation_id:3},{conversation_id:4},{task_id:999},{task_id:0}];
  await db.query("UPDATE tasks SET name='改名后的任务😀' WHERE id=1");
  const named=await withCallContextNames(db,rows);
  assert.equal(named[0]?.task_name,'改名后的任务😀');
  assert.equal(named[1]?.conversation_title,'独立会话');
  assert.equal(named[2]?.task_name,null);assert.equal(named[2]?.conversation_title,null);
  assert.equal(named[3]?.task_name,null);assert.equal(named[4]?.task_name,null);
  await db.query('UPDATE tasks SET deleted_at=NULL WHERE id=2');
  const bound=await withCallContextNames(db,[{conversation_id:4}]);
  assert.equal(bound[0]?.task_name,'任务二');assert.equal(bound[0]?.conversation_title,'任务二的会话');
  await db.query('INSERT INTO finding_retests VALUES(4,1)');
  const restricted=await withCallContextNames(db,[{conversation_id:4}]);
  assert.equal(restricted[0]?.task_name,null);assert.equal(restricted[0]?.conversation_title,null);
  assert.deepEqual(await withCallContextNames(db,[]),[]);
 });
 await t.test('pending transitions and persisted manual-test details',async()=>{
  await event('bash','running','tool_use',{runtime:'live'});
  const url='/api/tools/bash/call-history';assert.equal((await get(url+'?status=pending')).json().total,1);
  await db.query("UPDATE runtime_role_configs SET finished_at=now() WHERE id='live'");assert.equal((await get(url+'?status=pending')).json().total,0);
  const identity=JSON.stringify(['test','fixture']);
  await db.query("SELECT record_custom_tool_start('reg-new','Renamed',$1::jsonb,'test',now())",[identity]);
  await db.query('SELECT record_custom_tool_result($1::jsonb,false)',[identity]);
  await db.query(`INSERT INTO custom_tool_test_details(identity_hash,call_identity,arguments,result,finished_at) VALUES(md5($1::jsonb::text),$1::jsonb,'{"command":"echo fixture"}','{"output":"fixture"}',now())`,[identity]);
  const testURL='/api/tools/Renamed/call-history';const call=(await get(testURL)).json().items[0];assert.equal(call.test_detail,true);
  assert.equal((await detail(testURL,call.id,'input')).json().detail,'{"command":"echo fixture"}');assert.equal((await detail(testURL,call.id,'output')).json().detail,'{"output":"fixture"}');
 });
});
