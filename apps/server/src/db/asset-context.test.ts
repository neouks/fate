import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import {Database} from './index.js';
import {postgresDSN} from '../config/index.js';
import {currentAssetFocus,contextAssetBindings,focusPlannerChanges,resolveAssetFilter,assertNodeAsset} from './asset-context.js';
import {runContext} from '../tools/context.js';
import {searchContext,contextGetTool,contextSearchTool} from '../tools/context-read.js';
import {buildGraphOverview,graphOverviewTool} from '../tools/overview.js';
import {trafficSearchTool} from '../tools/traffic-search.js';
import {assetSearchTool,assetGetTool} from '../tools/assets.js';
import {readOperations} from './operation-journal.js';
import {plannerConvergenceState} from '../agent/planner-convergence.js';
import {directionFollowUps} from '../agent/direction-review.js';
import {pagePlannerNeeds} from './planner-needs.js';
import {PLANNER_HOST_INDEX_VERSION} from './planner-host-state.js';
import type {PlannerHistorySnapshot} from './planner-history.js';
import {searchTraffic} from '../evidence/search.js';
import {listFindingsTool} from '../tools/findings.js';
import {preparePlannerDelivery} from '../agent/planner-memory.js';

test('asset-focused retrieval, legacy associations and scope isolation',{skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:30000},async t=>{
 const schema='asset_context_'+randomUUID().replaceAll('-','');
 const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();
 const pool=new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema}`});const db=new Database(pool);
 try{
 await admin.query(`CREATE SCHEMA ${schema}`);
 await db.query(`CREATE TABLE tasks(id bigint PRIMARY KEY,exploration_id bigint,deleted_at timestamptz);
 CREATE TABLE assets(id bigint PRIMARY KEY,type text,url text,method text,domain text,ip text,port int);
 CREATE TABLE task_asset_links(task_id bigint,asset_id bigint);
 CREATE TABLE task_relations(task_id bigint,source_task_id bigint);
 CREATE TABLE tools(key text,enabled boolean,agents jsonb,description text);
 CREATE TABLE exploration_nodes(id bigint PRIMARY KEY,exploration_id bigint,kind text,state text,payload jsonb DEFAULT '{}',priority int DEFAULT 0,origin text,blocked_reason text,report_revision int DEFAULT 0,content_version int DEFAULT 1,owner text DEFAULT '',created_at timestamptz DEFAULT now());
 CREATE TABLE exploration_anchors(node_id bigint,asset_id bigint,PRIMARY KEY(node_id,asset_id));
 CREATE TABLE exploration_edges(exploration_id bigint,src_id bigint,dst_id bigint,rel text);
 CREATE TABLE findings(id bigint PRIMARY KEY,task_id bigint,node_id bigint,asset_ids jsonb DEFAULT '[]',evidence text DEFAULT '',report text DEFAULT '',vulnclass text,name text,severity text,summary text,status text,evidence_version int DEFAULT 1,created_at timestamptz DEFAULT now());
 CREATE FUNCTION exploration_node_readable(bigint,bigint) RETURNS boolean LANGUAGE sql AS $$SELECT EXISTS(SELECT 1 FROM tasks WHERE exploration_id=$1 AND deleted_at IS NULL)$$;
 CREATE FUNCTION goal_display_state(bigint) RETURNS text LANGUAGE sql AS $$SELECT state FROM exploration_nodes WHERE id=$1$$;
 INSERT INTO tasks VALUES(1,10,NULL),(2,20,NULL),(3,30,NULL),(4,40,now());
 INSERT INTO task_relations VALUES(1,2),(1,4);
 INSERT INTO assets(id,type,url,method,domain,ip) VALUES(1,'endpoint','http://a.test/login','POST',NULL,NULL),(2,'service','http://b.test',NULL,NULL,NULL),(3,'service','http://c.test',NULL,NULL,NULL);
 INSERT INTO task_asset_links VALUES(1,1),(1,2),(3,3);
 INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload) VALUES
 (100,10,'intent','running','{"summary":"test a"}'),(101,10,'intent','done','{"summary":"test b"}'),
 (110,10,'fact','confirmed','{"summary":"A fact","from_intent":100}'),
 (111,10,'fact','confirmed','{"summary":"legacy A","from_intent":100}'),
 (112,10,'fact','confirmed','{"summary":"explicit B","from_intent":100}'),
 (113,10,'fact','confirmed','{"summary":"unbound"}'),
 (114,10,'finding','confirmed','{"summary":"finding B","from_intent":100}'),
 (120,20,'fact','confirmed','{"summary":"source A"}'),
 (130,30,'fact','confirmed','{"summary":"unrelated task"}'),
 (140,40,'fact','confirmed','{"summary":"deleted task"}');
 INSERT INTO exploration_anchors VALUES(100,1),(101,2),(110,1),(112,2),(120,1),(130,1),(140,1);
 INSERT INTO exploration_edges VALUES(10,100,110,'yields'),(10,100,111,'yields'),(10,100,112,'yields'),(10,100,114,'yields');
 INSERT INTO findings(id,task_id,node_id,asset_ids,summary) VALUES(1,1,114,'[2]','finding B');
 INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload) SELECT i,10,'fact','confirmed','{"summary":"unrelated newer B"}' FROM generate_series(200,230) i;
 INSERT INTO exploration_anchors SELECT i,2 FROM generate_series(200,230) i;`);
 await db.query(readFileSync(new URL('./sql/asset-context.sql',import.meta.url),'utf8'));
 const worker=runContext(db,1,10,'worker',{intentID:100});
 const planner=runContext(db,1,10,'planner',{contextAssetIDs:[1]});
 await t.test('explicit evidence assets override originating-intent associations without changing coverage',async()=>{
  const b=await contextAssetBindings(db,10,[110,111,112,113,114]);
  assert.deepEqual(b.get(110),[{asset_id:1,binding:'explicit'}]);
  assert.deepEqual(b.get(111),[{asset_id:1,binding:'intent_context'}]);
  assert.deepEqual(b.get(112),[{asset_id:2,binding:'explicit'}]);
  assert.deepEqual(b.get(114),[{asset_id:2,binding:'explicit'}]);assert.equal(b.has(113),false);
  assert.equal((await db.query('SELECT count(*) FROM exploration_anchors WHERE node_id=111')).rows[0].count,'0');
  await assert.rejects(assertNodeAsset(db,112,1));await assertNodeAsset(db,112,2);
 });
 await t.test('focus follows own intent and actual new writebacks, explicit overrides are optional',async()=>{
  assert.deepEqual((await currentAssetFocus(worker)).asset_ids,[1,2]);
  assert.deepEqual(await resolveAssetFilter(planner,{}),[1]);
  assert.equal(await resolveAssetFilter(planner,{scope:'task'}),undefined);
  assert.deepEqual(await resolveAssetFilter(planner,{asset_id:2}),[2]);
 });
 await t.test('filter before LIMIT and reject a cursor from a different asset scope',async()=>{
  const first=await searchContext(planner,{types:['fact'],limit:1});assert.deepEqual(first.items.map(i=>i.node_id),[111]);
  assert.ok(first.next_cursor);
  const second=await searchContext(planner,{types:['fact'],limit:1,cursor:first.next_cursor!});
  assert.deepEqual(second.items.map(i=>i.node_id),[110]);assert.equal(second.has_more,false);
  await assert.rejects(searchContext({...planner,contextAssetIDs:[2]},{types:['fact'],limit:1,cursor:first.next_cursor!}));
  assert.deepEqual((await searchContext(planner,{scope:'task',q:'unbound'})).items.map(i=>i.node_id),[113]);
  assert.deepEqual((await searchContext(planner,{asset_id:2,q:'explicit B'})).items.map(i=>i.node_id),[112]);
  assert.deepEqual((await searchContext({...planner,contextAssetIDs:[]},{types:['fact']})).items,[]);
 });
 await t.test('cross-task queries require a live direct source relation',async()=>{
  assert.deepEqual((await searchContext(planner,{asset_id:1,task_id:2})).items.map(i=>i.node_id),[120]);
  await assert.rejects(searchContext(planner,{asset_id:1,task_id:3}));
  await assert.rejects(searchContext(planner,{asset_id:1,task_id:4}));
 });
 await t.test('off-focus and unbound changes retain notices and acknowledgement identities',async()=>{
  const changes=[110,112,113].map(id=>({ref:`node:${id}`,kind:'fact',state:'confirmed',version:1,source_task_id:1,summary:'large evidence',evidence:'detail'}));
  const projected=await focusPlannerChanges(db,10,changes,[1]);
  assert.equal((projected[0] as any).summary,'large evidence');
  assert.equal((projected[1] as any).summary,undefined);assert.equal((projected[1] as any).requires_read,true);
  assert.equal((projected[2] as any).ref,'node:113');
  const d=preparePlannerDelivery({taskID:1,expID:10,overview:{asset_context:{asset_ids:[1]}},todos:[],changes:projected,events:[],contextIDs:[1,2,3],triggers:''});
  assert.deepEqual(d.contextIDs,[1,2,3]);assert.deepEqual((d.currentState.asset_context as any).asset_ids,[1]);
 });
 await t.test('finding list defaults to active assets and supports explicit task-wide reads',async()=>{
  const parse=async(args:any)=>{const r=await listFindingsTool(planner).execute('list',args);assert.equal(r.isError,undefined,r.content[0]?.text);return JSON.parse(r.content[0]!.text!);};
  assert.equal((await parse({})).findings.length,0);
  assert.equal((await parse({asset_id:2})).findings[0].id,1);
  assert.equal((await parse({scope:'task'})).findings.length,1);
 });
 await t.test('reference reads check optional asset IDs and preserve the selector in continuation',async()=>{
  const get=contextGetTool(planner);
  const r=await get.execute('read',{items:[{ref:'node:110',asset_id:1,max_chars:40}]});
  assert.equal(r.isError,undefined,r.content[0]?.text);
  assert.equal(JSON.parse(r.content[0]!.text!).items[0].next_item.asset_id,1);
  assert.equal((await get.execute('read',{items:[{ref:'node:112',asset_id:1}]})).isError,true);
  assert.equal((await get.execute('read',{items:[{ref:'node:112'}]})).isError,undefined);
  assert.equal((await get.execute('read',{asset_id:1,items:[{ref:'node:112'}]})).isError,true);
  assert.equal((await get.execute('read',{asset_id:1,items:[{ref:'node:112',asset_id:2}]})).isError,undefined);
 });
 await db.query(`ALTER TABLE tasks ADD COLUMN goal_operator text DEFAULT 'AND';
 CREATE TABLE explorations(id bigint PRIMARY KEY,worker_queue_manual boolean DEFAULT false,planner_todos jsonb DEFAULT '[]');
 INSERT INTO explorations(id) VALUES(10),(20),(30),(40);
 ALTER TABLE exploration_nodes ADD COLUMN queue_position int DEFAULT 0;
 CREATE TABLE exploration_node_counts(exploration_id bigint,kind text,state text,n bigint);
 CREATE TABLE settings(key text,value text);
 CREATE TABLE engine_worker_slots(task_id bigint,phase text,token text,intent_id bigint);
 CREATE TABLE engine_task_leases(task_id bigint,token text,expires_at timestamptz);
 CREATE FUNCTION task_goal_progress(bigint) RETURNS TABLE(total bigint,met bigint,ready boolean) LANGUAGE sql AS $$SELECT 1::bigint,0::bigint,true$$;
 CREATE FUNCTION goal_rule_satisfied(bigint,bigint,boolean,text) RETURNS boolean LANGUAGE sql AS $$SELECT false$$;
 CREATE TABLE goal_acceptance(id bigint,goal_id bigint,evidence_id bigint);
 CREATE TABLE worker_operations(id bigint,task_id bigint,intent_id bigint,tool_name text,status text,is_error boolean,replayed boolean,started_at timestamptz,finished_at timestamptz,previous_id bigint,result jsonb);
 INSERT INTO worker_operations(id,task_id,intent_id,tool_name,status) VALUES(1,1,100,'bash','completed'),(2,1,101,'bash','completed');
 UPDATE exploration_nodes SET payload=payload||'{"execution_stop":{"reason":"completed"}}' WHERE id=100;
 UPDATE exploration_nodes SET payload=payload||'{"follow_up":{"positive":"observation","question":"next","blocker":"none"}}' WHERE id IN(110,112);`);
 await t.test('overview, convergence and follow-up evidence remain asset scoped; global controls remain visible',async()=>{
  const focused=await db.transaction(tx=>buildGraphOverview({...planner,db:tx},{forWorker:true,localOnly:true}));
  assert.deepEqual((focused.recent_facts as any[]).map(n=>n.id),[111,110]);
  assert.equal((focused.goal_completion as any).operator,'AND');
  assert.equal((focused.running_intents as any[])[0].id,100);
  const broad=await db.transaction(tx=>buildGraphOverview({...planner,db:tx},{forWorker:true,localOnly:true,focusAssetIDs:null}));
  assert.equal((broad.recent_facts as any[]).length,20);
  assert.deepEqual((await plannerConvergenceState(db,1,10,{forPrompt:true,assetIDs:[1]})).observations.map(n=>Number(n.id)),[111,110]);
  assert.deepEqual((await directionFollowUps(planner)).items.map(n=>Number(n.id)),[110]);
 });
 await t.test('operation queries support optional asset filters without widening Worker ownership',async()=>{
  assert.deepEqual((await readOperations(planner)).items.map(i=>i.id),[1]);
  assert.deepEqual((await readOperations(planner,{asset_id:2})).items.map(i=>i.id),[2]);
  assert.equal((await readOperations(planner,{scope:'task'})).items.length,2);
  await assert.rejects(readOperations(worker,{intent_id:101,asset_id:2}));
  assert.equal((await readOperations(worker,{asset_id:2})).items.length,0);
 });
 await t.test('durable unread history is filtered before pagination, explicit cross-asset dependencies survive',async()=>{
  await db.query(`CREATE TABLE planner_history_sources(exploration_id bigint,task_id bigint,generation text,entry_count bigint,host_index_version int);
   CREATE TABLE planner_history_entries(exploration_id bigint,entry_id text,ordinal bigint);
   CREATE TABLE planner_host_state(exploration_id bigint,need_key text,need_hash text,need_priority int,subject_ref text,namespace text,key text,need_data text,content_version int,ordinal bigint);`);
  await db.query('INSERT INTO planner_history_sources VALUES(10,1,\'g\',3,$1)',[PLANNER_HOST_INDEX_VERSION]);
  for(const [i,id] of [110,112].entries())await db.query('INSERT INTO planner_host_state VALUES(10,$1,$1,70,$2,\'need\',$1,$3,1,$4)',
   [`k${i}`,`node:${id}`,JSON.stringify({ref:`node:${id}`,priority:70,reason:'unread_range'}),i]);
  const snapshot={taskID:1,expID:10,sessionID:'s',generation:'g',count:3} as PlannerHistorySnapshot;
  const scoped=await pagePlannerNeeds(db,snapshot,[],10,undefined,undefined,[1]);
  assert.deepEqual(scoped.items.map(i=>i.ref),['node:110']);
  assert.equal((await pagePlannerNeeds(db,snapshot,[],10)).items.length,2);
  const dependency={ref:'node:112',priority:95,reason:'dependency_changed' as const};
  const withDependency=await pagePlannerNeeds(db,snapshot,[dependency],10,undefined,undefined,[1]);
  assert.ok(withDependency.items.some(i=>i.ref==='node:112'&&i.reason==='dependency_changed'));
 });
 await t.test('asset selectors are optional in model-visible retrieval schemas',()=>{
  for(const tool of [contextSearchTool(planner),listFindingsTool(planner),graphOverviewTool(planner),trafficSearchTool(planner),assetSearchTool(planner)]){
   const schema=tool.parameters as any;assert.ok(schema.properties.asset_id,tool.name);assert.ok(!schema.required?.includes('asset_id'));
  }
  assert.ok((assetGetTool(planner).parameters as any).properties.ids);
  assert.ok((contextGetTool(planner).parameters as any).properties.items.items.properties.asset_id);
  assert.match(contextSearchTool(planner).description,/operations\/needs 支持可选 asset_id/);
 });
 await db.query(`CREATE TABLE traffic_evidence_snapshots(id text PRIMARY KEY,task_id bigint,captured_at bigint,url text,method text,status int,intent_id bigint,capture_source text,request_state text,response_state text,req_len bigint,resp_len bigint);
 CREATE TABLE traffic_exchanges(id text,task_id bigint);
 INSERT INTO traffic_evidence_snapshots VALUES
 ('a',1,1,'http://a.test/login?x=1','POST',200,100,'test','complete','complete',1,1),
 ('b',1,2,'http://b.test/path','GET',200,100,'test','complete','complete',1,1),
 ('wrong-method',1,3,'http://a.test/login','GET',200,100,'test','complete','complete',1,1),
 ('wrong-path',1,4,'http://a.test/login-extra','POST',200,100,'test','complete','complete',1,1);
 INSERT INTO traffic_exchanges SELECT id,task_id FROM traffic_evidence_snapshots;`);
 await t.test('traffic uses captured URL and method, never a broad intent mandate',async()=>{
  assert.deepEqual((await searchTraffic(db,1,{asset_id:1})).items.map(i=>i.id),['a']);
  assert.deepEqual((await searchTraffic(db,1,{asset_id:2})).items.map(i=>i.id),['b']);
  assert.equal((await searchTraffic(db,1,{asset_id:3})).items.length,0);
  assert.equal((await searchTraffic(db,1,{})).items.length,4);
  const first=await searchTraffic(db,1,{limit:1});assert.ok(first.next);
  await assert.rejects(searchTraffic(db,1,{...first.next!,asset_id:1}));
  await db.query("INSERT INTO assets(id,type,domain,port) VALUES(4,'service','b.test',80),(5,'service','b.test',8080); INSERT INTO task_asset_links VALUES(1,4),(1,5)");
  assert.deepEqual((await searchTraffic(db,1,{asset_id:4})).items.map(i=>i.id),['b']);
  assert.equal((await searchTraffic(db,1,{asset_id:5})).items.length,0);
 });
 }finally{await pool.end();await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.end();}
});
