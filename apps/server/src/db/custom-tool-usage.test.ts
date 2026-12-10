import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import Fastify from 'fastify';
import os from 'node:os';
import {postgresDSN} from '../config/index.js';
import {Database} from './index.js';
import {customToolUsageStats} from './custom-tool-usage.js';
import {registerCustomToolRoutes} from '../http/routes/custom-tools.js';

const enabled=process.env.FATE_TEST_POSTGRES==='1';
test('custom call metering deduplicates all receipt paths, survives renames/deletions and counts test execution',{skip:!enabled,timeout:30000},async()=>{
 const schema='usage_test_'+randomUUID().replaceAll('-','');
 const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();
 const pool=new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema}`,max:4});
 const db=new Database(pool);
 const app=Fastify();
 try{
  await admin.query(`CREATE SCHEMA ${schema}`);
  await db.query(`CREATE TABLE tools(key text PRIMARY KEY,registration_id text,system boolean,kind text,exec jsonb);
   CREATE TABLE activity(id bigserial PRIMARY KEY,exploration_id bigint,worker text,node_id bigint,main_seg int,metadata jsonb DEFAULT '{}',kind text,tool text,tool_use_id text,is_error boolean DEFAULT false,detail text,created_at timestamptz DEFAULT now());
   CREATE TABLE conversation_activities(LIKE activity INCLUDING ALL);
   ALTER TABLE conversation_activities ADD COLUMN conversation_id bigint;
   INSERT INTO tools VALUES ('Check','reg-a',false,'bash','{"tool_path":"/tmp/check.sh"}'),('Jar','reg-b',false,'bash','{"tool_path":"/tmp/check.jar"}');`);
  await db.query(readFileSync(new URL('./sql/tool-call-rollups.sql',import.meta.url),'utf8'));
  const event=async(table:string,call:string,kind:string,tool='Check',error=false,metadata:Record<string,unknown>={},detail='{}')=>{
   await db.query(`INSERT INTO ${table}(exploration_id,${table==='activity'?'node_id':'conversation_id'},worker,kind,tool,tool_use_id,is_error,metadata,detail) VALUES(1,2,'worker',$1,$2,$3,$4,$5,$6)`,[kind,tool,call,error,JSON.stringify(metadata),detail]);
  };
  // Existing records predate the new ledger, including a path invocation.
  await event('activity','old','tool_use');await event('activity','old','tool_result');
  await event('conversation_activities','jar','tool_use','bash',false,{},JSON.stringify({command:'java -jar /tmp/check.jar'}));
  await event('conversation_activities','jar','tool_result','bash',true);
  await db.query(readFileSync(new URL('./sql/custom-tool-usage.sql',import.meta.url),'utf8'));
  let stats=await customToolUsageStats(db);
  assert.equal(stats.get('reg-a')?.calls,1);assert.equal(stats.get('reg-b')?.failed,1);
  await Promise.all(Array.from({length:8},()=>event('activity','parallel','tool_use')));
  await event('activity','parallel','tool_result','Check',true);
  await event('activity','interrupted','tool_use');
  await event('conversation_activities','out-of-order','tool_result');
  await event('conversation_activities','out-of-order','tool_use');
  const native={native_event:{runtime_id:'runtime',call_key:'same-call'},custom_tool_calls:[{registration_id:'reg-a',name:'Check',via:'direct'}]};
  await event('activity','native','tool_use','Check',false,native);
  await event('conversation_activities','native','tool_use','Check',false,native);
  await event('conversation_activities','native','tool_result','Check',false,native);
  await db.query("UPDATE tools SET key='Renamed' WHERE key='Check'");
  await event('activity','renamed','tool_use','Renamed');await event('activity','renamed','tool_result','Renamed');
  stats=await customToolUsageStats(db);
  assert.deepEqual([stats.get('reg-a')?.calls,stats.get('reg-a')?.succeeded,stats.get('reg-a')?.failed,stats.get('reg-a')?.unknown],[6,4,1,1]);
  await db.query('DELETE FROM activity; DELETE FROM conversation_activities');
  assert.equal((await customToolUsageStats(db)).get('reg-a')?.calls,6);
  await db.query("DELETE FROM tools WHERE key='Renamed'; INSERT INTO tools VALUES('Renamed','reg-new',false,'bash','{}')");
  assert.equal((await customToolUsageStats(db)).get('reg-new'),undefined);
  app.decorate('db',db);app.decorate('dataDir',os.tmpdir());registerCustomToolRoutes(app);
  const call=(command:string,extra:Record<string,unknown>={})=>app.inject({method:'POST',url:'/api/tools/custom/test',payload:{key:'Renamed',registration_id:'reg-new',kind:'bash',params:{command},exec:{timeout_ms:100},...extra}});
  // Plain local commands only. Proxy lookup is a configuration read.
  await db.query('CREATE TABLE settings(key text PRIMARY KEY,value text)');
  assert.equal((await call('printf counted')).json().is_error,false);
  const testDetail=(await db.query('SELECT arguments,result FROM custom_tool_test_details ORDER BY finished_at DESC LIMIT 1')).rows[0];
  assert.equal(JSON.parse(testDetail!.arguments).params.command,'printf counted');
  assert.equal(JSON.parse(testDetail!.result).output,'counted');
  assert.equal((await call('exit 7')).json().is_error,true);
  assert.equal((await call('sleep 2')).json().is_error,true);
  await call('printf not-run',{action:'check'});
  assert.equal((await call('printf not-run',{registration_id:'stale'})).statusCode,409);
  const fresh=(await customToolUsageStats(db)).get('reg-new');
  assert.deepEqual([fresh?.calls,fresh?.succeeded,fresh?.failed,fresh?.unknown],[3,1,2,0]);
  const counts=await app.inject({url:'/api/tools/usage-stats'});
  assert.equal(counts.statusCode,200);
  assert.equal(counts.json().tools.find((row:any)=>row.registration_id==='reg-new').calls,3);
  const address=await app.listen({host:'127.0.0.1',port:0});
  const controller=new AbortController();
  const request=fetch(address+'/api/tools/custom/test',{method:'POST',headers:{'content-type':'application/json'},signal:controller.signal,
   body:JSON.stringify({key:'Renamed',registration_id:'reg-new',kind:'bash',params:{command:'sleep 5'},exec:{timeout_ms:10000}})}).catch(()=>undefined);
  for(let attempt=0;attempt<100;attempt++){
   if((await customToolUsageStats(db)).get('reg-new')?.calls===4)break;
   await new Promise(resolve=>setTimeout(resolve,20));
  }
  controller.abort();await request;
  for(let attempt=0;attempt<100;attempt++){
   if((await customToolUsageStats(db)).get('reg-new')?.failed===3)break;
   await new Promise(resolve=>setTimeout(resolve,20));
  }
  const cancelled=(await customToolUsageStats(db)).get('reg-new');
  assert.deepEqual([cancelled?.calls,cancelled?.failed,cancelled?.unknown],[4,3,0]);
  // Reapplying migration and backfill is idempotent.
  await db.query(readFileSync(new URL('./sql/custom-tool-usage.sql',import.meta.url),'utf8'));
  assert.equal((await customToolUsageStats(db)).get('reg-new')?.calls,4);
 }finally{
  await app.close();await pool.end();await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.end();
 }
});
