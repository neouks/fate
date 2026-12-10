import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import Fastify from 'fastify';
import {postgresDSN} from '../config/index.js';
import {Database} from './index.js';
import {aggregateUsage,dashboardUsage} from './usage-ledger.js';
import {authorizedEvidenceIDs,authorizeEvidence} from '../evidence/authorization.js';
import {recentTraffic} from '../evidence/recent.js';
import {registerDashboardRoutes} from '../http/routes/dashboard.js';

test('dashboard accounting and batched visibility preserve semantics',{skip:process.env.FATE_TEST_POSTGRES!=='1'},async t=>{
 const schema='perf_'+randomUUID().replaceAll('-','');
 const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();await admin.query(`CREATE SCHEMA ${schema}`);
 const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema}`}));
 t.after(async()=>{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
 await db.query(`CREATE TABLE llm_usage_ledger(
  request_id text PRIMARY KEY,task_id bigint,conversation_id bigint,intent_id bigint,main_seg int,
  runtime_id text,turn_id text,scope_key text,worker_name text,role text DEFAULT 'worker',purpose text DEFAULT 'conversation',
  profile_id bigint,profile_name text,model text DEFAULT 'test',status text DEFAULT 'completed',usage jsonb,
  quality text DEFAULT 'complete',input_semantics text DEFAULT 'exclusive_cache',source text,created_at timestamptz DEFAULT now(),finished_at timestamptz);
  CREATE TABLE tasks(id bigint PRIMARY KEY,exploration_id bigint,deleted_at timestamptz,description text);
  CREATE FUNCTION exploration_node_readable(bigint,bigint) RETURNS boolean LANGUAGE sql AS 'SELECT $2<>99';
  INSERT INTO tasks VALUES(1,10,NULL,'first'),(2,20,now(),'deleted'),(3,30,NULL,'third');`);
 const insert=async(id:string,source:string,scope:string,input:number,extra:Record<string,unknown>={})=>{
  const row={request_id:id,source,scope_key:scope,task_id:1,role:'worker',runtime_id:scope,profile_id:1,profile_name:'Profile',
   quality:'complete',usage:JSON.stringify({input,output:10,cacheRead:900,cacheWrite:0}),...extra};
  await db.query(`INSERT INTO llm_usage_ledger(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map((_,i)=>`$${i+1}`).join(',')})`,Object.values(row));
 };
 await insert('p','provider','s',100);
 await insert('n','native_response','s',100); // Same physical request must not double count.
 await insert('legacy-covered','legacy_results','s',999);
 await insert('native-only','native_response','n',50);
 await insert('legacy-only','legacy_results','l',40);
 await insert('other-task','provider','s',60,{task_id:3,profile_id:null});
 await insert('conversation','provider','s',70,{conversation_id:7});
 await insert('uncertain','provider','u',80,{quality:'unknown'});
 await insert('ambiguous-old','legacy_results','old',999,{runtime_id:null,created_at:'2000-01-01T00:00:00Z'});
 await insert('ambiguous-p','provider','ap',30,{task_id:1,created_at:'2000-01-01T00:00:01Z'});
 await insert('ambiguous-end','legacy_results','end',999,{runtime_id:null,created_at:'2000-01-01T00:00:02Z'});

 await t.test('provider priority, task isolation, uncertain history and all-time/day grouping',async()=>{
  const all=(await aggregateUsage(db))[0]!;
  assert.equal(all.calls,6); // 5 physical + one native-only; legacy totals do not invent calls.
  assert.equal(all.legacy_records,2);
  assert.equal(all.usage_complete,false);
  assert.equal(all.input_tokens,1000+950+940+960+970+980+930+1899);
  for(const days of [1,30,3650]){
   const snapshot=await dashboardUsage(db,days);
   const norm=(v:unknown)=>JSON.parse(JSON.stringify(v));
   const sort=(rows:Record<string,any>[])=>norm(rows.map(r=>({...r,models:[...r.models].sort(),profile_ids:[...r.profile_ids].sort()})).sort((a:any,b:any)=>a.bucket.localeCompare(b.bucket)));
   assert.deepEqual(norm(snapshot.total),norm(all));
   assert.deepEqual(sort(snapshot.by_profile),sort(await aggregateUsage(db,{},'profile')));
   assert.deepEqual(sort(snapshot.daily),sort(await aggregateUsage(db,{days},'profile_day')));
   assert.deepEqual(norm(snapshot.unassigned_time),norm((await aggregateUsage(db,{timeKnown:false}))[0]));
   assert.equal(snapshot.unverified_history.length,1);
  }
 });
 await t.test('authorization batches by owner and rejects deleted/revoked/invalid evidence',async()=>{
  const rows=Array.from({length:250},(_,i)=>({id:String(i),task_id:1,intent_id:1,url:`https://host${i}.test/path`}));
  rows.push({id:'deleted',task_id:2,intent_id:1,url:'https://deleted.test'}, {id:'revoked',task_id:1,intent_id:99,url:'https://revoked.test'},
   {id:'invalid',task_id:1,intent_id:1,url:'invalid'});
  const before=db.runtimeMetrics().queries;
  assert.equal((await authorizedEvidenceIDs(db,rows)).length,250);
  assert.equal(db.runtimeMetrics().queries-before,1);
  await assert.rejects(authorizeEvidence(db,rows.at(-2)!));
 });
 await t.test('recent traffic traverses denied pages and never reads packet bodies',async()=>{
  await db.query(`CREATE TABLE traffic_evidence_snapshots(id text PRIMARY KEY,captured_at bigint,method text,url text,status int,
   content_type text,resp_len bigint,task_id bigint,intent_id bigint,capture_source text,request_state text,response_state text,req_len bigint);
   CREATE TABLE traffic_exchanges(id text PRIMARY KEY,host text,truncated boolean);
   INSERT INTO traffic_evidence_snapshots SELECT i::text,i,'GET','https://example.test/'||i,200,'text/plain',10,1,
    CASE WHEN i>60 THEN 99 ELSE 1 END,'test','complete','complete',0 FROM generate_series(1,170) i;
   INSERT INTO traffic_exchanges SELECT id,'example.test',false FROM traffic_evidence_snapshots;`);
  const recent=await recentTraffic(db);
  assert.equal(recent.exchanges.length,50);
  assert.equal(recent.exchanges[0]!.id,'60');assert.equal(recent.exchanges.at(-1)!.id,'11');
  await db.query('UPDATE tasks SET deleted_at=now() WHERE id=1');
  assert.equal((await recentTraffic(db)).exchanges.length,0);
  await db.query('UPDATE tasks SET deleted_at=NULL WHERE id=1');
 });
 await t.test('empty database returns valid zero totals',async()=>{
  await db.query('TRUNCATE llm_usage_ledger');const result=await dashboardUsage(db,30);
  assert.equal(result.total.input_tokens,0);assert.deepEqual(result.daily,[]);assert.deepEqual(result.by_profile,[]);
 });
 await t.test('activity preview is bounded and preserves task and activity permissions',async()=>{
  await db.query(`ALTER TABLE tasks ADD COLUMN archived_at timestamptz;
   CREATE TABLE activity(id bigint,exploration_id bigint,node_id bigint,worker text,kind text,tool text,summary text,detail text,created_at timestamptz,is_error boolean,metadata jsonb);
   CREATE FUNCTION exploration_activity_readable(bigint,bigint,jsonb) RETURNS boolean LANGUAGE sql AS 'SELECT $2<>99';
   INSERT INTO activity SELECT i,10,CASE WHEN i>40 THEN 99 ELSE 1 END,'main','text',NULL,repeat('x',20000),repeat('secret',10000),now(),false,'{}' FROM generate_series(1,50) i;`);
  const app=Fastify();app.decorate('db',db);registerDashboardRoutes(app);
  try{
   const response=await app.inject('/api/dashboard/activity?task=1');assert.equal(response.statusCode,200);
   const items=response.json().items;assert.equal(items.length,30);assert.equal(items[0].seq,40);
   assert.equal(items[0].summary.length,400);assert.equal(items[0].worker,'mainagent');assert.ok(!('detail' in items[0]));
   for(const task of ['-1','bad','0'])assert.equal((await app.inject('/api/dashboard/activity?task='+task)).statusCode,400);
   assert.equal((await app.inject('/api/dashboard/activity?task=2')).statusCode,404);
   await db.query('UPDATE tasks SET archived_at=now() WHERE id=1');
   assert.equal((await app.inject('/api/dashboard/activity?task=1')).statusCode,404);
  }finally{await app.close();}
 });
});
