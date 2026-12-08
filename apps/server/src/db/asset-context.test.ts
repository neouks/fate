import {graphProjectionMetrics,clearGraphProjectionCache} from './graph-projection.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import {Database} from './index.js';
import {postgresDSN} from '../config/index.js';
import {currentAssetFocus,contextAssetBindings,focusPlannerChanges,resolveAssetFilter,assertNodeAsset} from './asset-context.js';
import {expandAssetScope} from './asset-scope.js';
import {conversationDomainTools} from '../tools/conversations.js';
import {contextNode,contextRelations} from '../tools/context-pages.js';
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

test('asset-focused retrieval, legacy associations and scope isolation',{skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:60000},async t=>{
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
 await db.query(readFileSync(new URL('./sql/context-search.sql',import.meta.url),'utf8'));
 const worker=runContext(db,1,10,'worker',{intentID:100});
 const planner=runContext(db,1,10,'planner',{contextAssetIDs:[1]});
 await t.test('explicit evidence assets override originating-intent associations without changing coverage',async()=>{
  const b=await contextAssetBindings(db,10,[110,111,112,113,114]);
  assert.deepEqual(b.get(110),[{asset_id:1,binding:'explicit'}]);
  assert.deepEqual(b.get(111),[{asset_id:1,binding:'intent_context'}]);
  assert.deepEqual(b.get(112),[{asset_id:2,binding:'explicit'}]);
  assert.deepEqual(b.get(114),[{asset_id:2,binding:'explicit'}]);assert.equal(b.has(113),false);
  assert.equal((await db.query('SELECT count(*) FROM exploration_anchors WHERE node_id=111')).rows[0].count,'0');
  await assert.rejects(assertNodeAsset(planner,112,1));await assertNodeAsset(planner,112,2);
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
 await t.test('a conditional negative report keeps scope on search, overview and paged reads',async()=>{
  const original=(await db.query('SELECT payload FROM exploration_nodes WHERE id=111')).rows[0].payload;
  const scope={tested:'匿名 GET /example 返回 403',not_tested:'其他身份未验证',limitations:'仅当前身份和请求条件'};
  try{
   await db.query("UPDATE exploration_nodes SET payload=payload||$1::jsonb,content_version=content_version+1 WHERE id=111",[JSON.stringify({scope,observation_type:'negative',evidence:'HTTP 403 Forbidden'})]);
   const found=(await searchContext(planner,{q:'legacy A'})).items.find(i=>i.node_id===111)!;
   assert.deepEqual(found.scope_preview,scope);assert.equal(found.semantic_verified,false);assert.equal(found.requires_evidence_read,true);
   const overview=await db.transaction(tx=>buildGraphOverview({...planner,db:tx},{forWorker:true,localOnly:true}));
   const recent=(overview.recent_facts as any[]).find(i=>i.id===111);
   assert.deepEqual(recent.scope_preview,scope);assert.equal(recent.observation_type,'negative');
   const tool=contextGetTool(planner);
   const response=await tool.execute('read-scoped',{items:[{ref:'node:111',view:'detail',field:'/payload/evidence',offset:0,max_chars:4}]} as any);
   const item=JSON.parse(response.content[0]!.text!).items[0];
   assert.equal(item.content,'HTTP');assert.ok(item.next_item);
   assert.deepEqual(item.evidence_scope.scope_preview,scope);assert.equal(item.evidence_scope.scope_verified,false);
   assert.equal(item.evidence_scope.claim,'reported_negative');
   const legacy=(await searchContext(planner,{q:'A fact'})).items.find(i=>i.node_id===110)!;
   assert.equal(legacy.scope_status,'incomplete');assert.equal(legacy.semantic_verified,false);
  }finally{await db.query('UPDATE exploration_nodes SET payload=$1,content_version=content_version+1 WHERE id=111',[original]);clearGraphProjectionCache(db);}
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
 await db.query(`INSERT INTO assets(id,type,domain,ip,url,method,port) VALUES
 (10,'root_domain','example.com',NULL,NULL,NULL,NULL),
 (11,'service',NULL,NULL,'https://EXAMPLE.com:443/base',NULL,NULL),
 (12,'endpoint',NULL,NULL,'https://example.com/api/users','GET',NULL),
 (13,'endpoint',NULL,NULL,'https://example.com/api/users','POST',NULL),
 (14,'endpoint',NULL,NULL,'https://example.com:8443/api/users','GET',NULL),
 (15,'endpoint',NULL,NULL,'http://example.com/api/users','GET',NULL),
 (16,'endpoint',NULL,NULL,'https://example.com.evil/api/users','GET',NULL),
 (17,'endpoint',NULL,NULL,'https://sub.example.com/api/users','GET',NULL),
 (18,'service','another.test','192.0.2.1','https://another.test',NULL,NULL),
 (19,'endpoint',NULL,NULL,'https://example.com/hidden','GET',NULL),
 (20,'endpoint',NULL,NULL,'https://example.com/deleted','GET',NULL),
 (21,'endpoint',NULL,NULL,'https://example.com/source','GET',NULL),
 (22,'ip',NULL,'192.0.2.1',NULL,NULL,NULL),
 (23,'endpoint',NULL,NULL,'http://192.0.2.1/api','GET',NULL),
 (24,'ip',NULL,'2001:db8::1',NULL,NULL,NULL),
 (25,'endpoint',NULL,NULL,'http://[2001:db8::1]:8080/api','GET',NULL),
 (26,'service','example.com',NULL,NULL,NULL,8443);
 INSERT INTO task_asset_links SELECT 1,id FROM assets WHERE id BETWEEN 10 AND 26 AND id NOT IN (19,20,21);
 INSERT INTO task_asset_links VALUES(3,19),(4,20),(2,21);
 INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload)
 SELECT 300+id,CASE id WHEN 19 THEN 30 WHEN 20 THEN 40 WHEN 21 THEN 20 ELSE 10 END,'fact','confirmed',jsonb_build_object('summary','evidence for asset '||id) FROM assets WHERE id BETWEEN 12 AND 25;
 INSERT INTO exploration_anchors SELECT 300+id,id FROM assets WHERE id BETWEEN 12 AND 25;
 INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload) VALUES
 (400,10,'intent','running','{"summary":"endpoint worker","execution_stop":{"reason":"completed"}}'),
 (401,10,'intent','done','{"summary":"POST worker"}'),
 (402,10,'intent','done','{"summary":"off host worker"}'),
 (900,10,'digest','confirmed','{"member_ids":[312,313,316]}');
 INSERT INTO exploration_anchors VALUES(400,12),(401,13),(402,16);
 INSERT INTO exploration_edges VALUES(10,400,312,'yields'),(10,313,312,'derived_from'),(10,316,312,'derived_from');
 UPDATE exploration_nodes SET payload=payload||'{"from_intent":400,"follow_up":{"positive":"child evidence","question":"next","blocker":"none"}}' WHERE id=312;
 UPDATE exploration_nodes SET kind='finding' WHERE id=313;
 INSERT INTO findings(id,task_id,node_id,asset_ids,summary) VALUES(2,1,313,'[13]','POST child finding');
 INSERT INTO worker_operations(id,task_id,intent_id,tool_name,status) VALUES(3,1,400,'bash','completed'),(4,1,402,'bash','completed');
 CREATE TABLE activity(id bigint,exploration_id bigint,node_id bigint,kind text,summary text,detail text,worker text,is_error boolean,created_at timestamptz DEFAULT now());
 INSERT INTO activity(id,exploration_id,node_id,kind,summary) VALUES(1,10,400,'tool','child activity'),(2,10,402,'tool','off host activity');
 INSERT INTO traffic_evidence_snapshots VALUES
 ('host-get',1,10,'https://EXAMPLE.com:443/api/users?x=1','GET',200,400,'test','complete','complete',1,1),
 ('host-post',1,11,'https://example.com/api/users','POST',200,400,'test','complete','complete',1,1),
 ('host-port',1,12,'https://example.com:8443/api/users','GET',200,400,'test','complete','complete',1,1),
 ('host-http',1,13,'http://example.com/api/users','GET',200,400,'test','complete','complete',1,1),
 ('host-lookalike',1,14,'https://example.com.evil/api/users','GET',200,400,'test','complete','complete',1,1),
 ('host-subdomain',1,15,'https://sub.example.com/api/users','GET',200,400,'test','complete','complete',1,1),
 ('host-unregistered',1,16,'https://example.com/not-registered','GET',200,400,'test','complete','complete',1,1),
 ('host-root',1,17,'https://example.com?x=1','GET',200,400,'test','complete','complete',1,1);
 INSERT INTO traffic_exchanges SELECT id,task_id FROM traffic_evidence_snapshots WHERE captured_at>=10;`);
 const hostPlanner={...planner,contextAssetIDs:[10]};
 await t.test('host descendants are task scoped, exact hosts; services preserve origin, endpoints preserve identity',async()=>{
  assert.deepEqual(await expandAssetScope(db,1,[10]),[10,11,12,13,14,15,21,26]);
  assert.deepEqual(await expandAssetScope(db,1,[11]),[11,12,13,21]);
  assert.deepEqual(await expandAssetScope(db,1,[12]),[12]);
  assert.deepEqual(await expandAssetScope(db,1,[26]),[14,26]);
  assert.deepEqual(await expandAssetScope(db,1,[22]),[22,23]);
  assert.deepEqual(await expandAssetScope(db,1,[24]),[24,25]);
  assert.deepEqual(await expandAssetScope(db,1,[19,20]),[]);
  const anchorCount=(await db.query('SELECT count(*) FROM exploration_anchors')).rows[0].count;
  assert.deepEqual((await searchContext(planner,{asset_id:10,types:['fact','finding']})).items.map(i=>i.node_id),[315,314,313,312]);
  assert.deepEqual((await searchContext(planner,{asset_id:11,types:['fact','finding']})).items.map(i=>i.node_id),[313,312]);
  assert.deepEqual((await searchContext(planner,{asset_id:12,types:['fact','finding']})).items.map(i=>i.node_id),[312]);
  assert.deepEqual((await searchContext(planner,{asset_id:10,task_id:2})).items.map(i=>i.node_id),[321]);
  assert.equal((await db.query('SELECT count(*) FROM exploration_anchors')).rows[0].count,anchorCount);
 });
 await t.test('default Planner/Worker focus and all evidence summaries include descendants',async()=>{
  assert.deepEqual(await resolveAssetFilter(hostPlanner,{}),[10,11,12,13,14,15,21,26]);
  await db.query('INSERT INTO exploration_anchors VALUES(100,10)');
  assert.ok((await currentAssetFocus(worker)).asset_ids.includes(12));
  await db.query('DELETE FROM exploration_anchors WHERE node_id=100 AND asset_id=10');
  assert.deepEqual((await searchContext(hostPlanner,{types:['fact','finding']})).items.map(i=>i.node_id),[315,314,313,312]);
  const overview=await db.transaction(tx=>buildGraphOverview({...hostPlanner,db:tx},{forWorker:true,localOnly:true}));
  assert.deepEqual((overview.recent_facts as any[]).map(n=>n.id),[315,314,313,312]);
  assert.deepEqual((await plannerConvergenceState(db,1,10,{assetIDs:[10]})).observations.map(n=>Number(n.id)),[315,314,313,312]);
  assert.deepEqual((await directionFollowUps(hostPlanner)).items.map(n=>Number(n.id)),[312]);
  const findings=await listFindingsTool(hostPlanner).execute('list',{});
  assert.equal(findings.isError,undefined,findings.content[0]?.text);
  assert.deepEqual(JSON.parse(findings.content[0]!.text!).findings.map((f:any)=>f.id),[2]);
  const changes=await focusPlannerChanges(db,10,[{ref:'node:312',kind:'fact',summary:'retained'}],(await currentAssetFocus(hostPlanner)).asset_ids);
  assert.equal((changes[0] as any).summary,'retained');
 });
 await t.test('parent selectors work for reference reads, relation pages, execution records and durable needs',async()=>{
  await assertNodeAsset(hostPlanner,312,10);await assertNodeAsset(hostPlanner,312,11);
  await assert.rejects(assertNodeAsset(hostPlanner,313,12));
  const r=await contextGetTool(hostPlanner).execute('read',{asset_id:10,items:[{ref:'node:312',view:'summary'}]});
  assert.equal(r.isError,undefined,r.content[0]?.text);
  assert.deepEqual((await contextRelations(hostPlanner,await contextNode(hostPlanner,900),'members',undefined,10)).items.map(n=>n.ref),['node:312','node:313']);
  assert.deepEqual((await contextRelations(hostPlanner,await contextNode(hostPlanner,312),'parents',undefined,11)).items.map(n=>n.ref),['node:313']);
  assert.deepEqual((await readOperations(hostPlanner)).items.map(n=>n.id),[3]);
  assert.deepEqual((await searchContext(hostPlanner,{asset_id:10,types:['activity']})).items.map(n=>n.ref),['activity:1']);
  await db.query("INSERT INTO planner_host_state VALUES(10,'child','child',70,'node:312','need','child',$1,1,2)",[JSON.stringify({ref:'node:312',priority:70,reason:'unread_range'})]);
  const snapshot={taskID:1,expID:10,sessionID:'s',generation:'g',count:3} as PlannerHistorySnapshot;
  assert.deepEqual((await pagePlannerNeeds(db,snapshot,[],10,undefined,undefined,[10])).items.map(n=>n.ref),['node:312']);
 });
 await t.test('finding detail supports parent assets, including legacy findings without graph nodes',async()=>{
  await db.query(`ALTER TABLE findings ADD COLUMN report_revision int DEFAULT 0;
   ALTER TABLE findings ADD COLUMN report_evidence_version int;
   CREATE TABLE finding_traffic_bindings(id bigint,finding_id bigint,snapshot_id text,position int);
   CREATE FUNCTION finding_readable(bigint) RETURNS boolean LANGUAGE sql AS $$SELECT EXISTS(SELECT 1 FROM findings f JOIN tasks t ON t.id=f.task_id WHERE f.id=$1 AND t.deleted_at IS NULL)$$;
   INSERT INTO findings(id,task_id,asset_ids,summary) VALUES(3,1,'[12]','legacy endpoint finding');`);
  const get=conversationDomainTools(hostPlanner,undefined).find(t=>t.name==='get_finding')!;
  for(const finding_id of [2,3]){
   const r=await get.execute('get',{finding_id,asset_id:10});
   assert.equal(r.isError,undefined,r.content[0]?.text);
  }
  assert.equal((await get.execute('get',{finding_id:2,asset_id:12})).isError,true);
  const platform=conversationDomainTools(runContext(db,0,0,'chat'),undefined).find(t=>t.name==='get_finding')!;
  assert.equal((await platform.execute('get',{finding_id:3,asset_id:10})).isError,undefined);
 });
 await t.test('traffic agrees with host, origin and endpoint boundaries, including default ports',async()=>{
  const ids=async(asset_id:number)=>(await searchTraffic(db,1,{asset_id,limit:20})).items.map(i=>i.id).sort();
  assert.deepEqual(await ids(10),['host-get','host-http','host-port','host-post','host-root','host-unregistered']);
  assert.deepEqual(await ids(11),['host-get','host-post','host-root','host-unregistered']);
  assert.deepEqual(await ids(12),['host-get']);
  assert.deepEqual(await ids(13),['host-post']);
  assert.deepEqual(await ids(26),['host-port']);
 });
 await t.test('large descendant sets are not truncated for filtering and new children invalidate cursors',async()=>{
  await db.query(`INSERT INTO assets(id,type,url,method) SELECT i,'endpoint','https://example.com/item/'||i,'GET' FROM generate_series(1000,1060) i;
   INSERT INTO task_asset_links SELECT 1,i FROM generate_series(1000,1060) i;
   INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload) SELECT i,10,'fact','confirmed',jsonb_build_object('summary','item '||i) FROM generate_series(1000,1060) i;
   INSERT INTO exploration_anchors SELECT i,i FROM generate_series(1000,1060) i;`);
  await db.query(`INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload) VALUES(2000,10,'fact','confirmed','{"summary":"many bindings"}');
   INSERT INTO exploration_anchors SELECT 2000,i FROM generate_series(1000,1060) i;`);
  const many=await focusPlannerChanges(db,10,[{ref:'node:2000',kind:'fact',summary:'keep evidence'}],[1060]);
  assert.equal((many[0] as any).summary,'keep evidence');
  await db.query('DELETE FROM exploration_anchors WHERE node_id=2000; DELETE FROM exploration_nodes WHERE id=2000');
  const first=await searchContext(hostPlanner,{asset_id:10,types:['fact'],limit:1});
  assert.equal(first.items[0]!.node_id,1060);
  assert.equal(first.search_scope.asset_ids!.length,50);
  assert.equal(first.search_scope.asset_count,69);assert.equal(first.search_scope.asset_ids_truncated,true);
  const second=await searchContext(hostPlanner,{asset_id:10,types:['fact'],limit:1,cursor:first.next_cursor!});
  assert.equal(second.items[0]!.node_id,1059);
  await db.query("INSERT INTO assets(id,type,url,method) VALUES(1061,'endpoint','https://example.com/new','GET'); INSERT INTO task_asset_links VALUES(1,1061)");
  await assert.rejects(searchContext(hostPlanner,{asset_id:10,types:['fact'],limit:1,cursor:first.next_cursor!}),/游标不属于当前查询/);
 });
 await t.test('indexed discovery handles aliases, scope, Unicode offsets, long evidence and synchronous changes',async()=>{
  await db.query(`INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload) VALUES
   (3000,10,'fact','confirmed','{"summary":"Password guessing only tested 20 candidates","observation_type":"negative","scope":{"not_tested":"other accounts and dictionaries"}}'),
   (3001,10,'fact','confirmed','{"summary":"文件上传接口验证","observation_type":"observed"}'),
   (3002,10,'fact','confirmed','{"summary":"weak password on another host"}'),
   (3003,30,'fact','confirmed','{"summary":"weak password outside permission"}');
   INSERT INTO exploration_anchors VALUES(3000,12),(3001,12),(3002,16),(3003,12);`);
  assert.deepEqual((await searchContext(hostPlanner,{q:'弱口令',match:'related'})).items.map(i=>i.node_id),[3000]);
  assert.deepEqual((await searchContext(hostPlanner,{q:'弱口令'})).items,[]);
  assert.deepEqual((await searchContext(hostPlanner,{topic:'weak_password',observation_type:'negative'})).items.map(i=>i.node_id),[3000]);
  assert.deepEqual((await searchContext(hostPlanner,{topic:'weak_password',observation_type:'observed'})).items,[]);
  assert.deepEqual((await searchContext(hostPlanner,{q:'tested candidates',match:'related'})).items.map(i=>i.node_id),[3000]);
  const body='前'.repeat(3795)+'🙂文件上传边界匹配'+ '后'.repeat(4200)+'final_unique_evidence';
  await db.query("UPDATE exploration_nodes SET payload=payload||jsonb_build_object('evidence',$1::text),content_version=content_version+1 WHERE id=3001",[body]);
  const page=await searchContext(hostPlanner,{q:'🙂文件上传边界匹配'});
  assert.equal(page.items[0]!.node_id,3001);assert.equal(page.items[0]!.match_offset,3795);
  assert.equal(page.items[0]!.field,'/payload/evidence');
  assert.equal((await searchContext(hostPlanner,{q:'final_unique_evidence'})).items[0]!.node_id,3001);
  await db.query("UPDATE findings SET report='index_only_report_marker' WHERE id=2");
  assert.equal((await searchContext(hostPlanner,{q:'index_only_report_marker'})).items[0]!.node_id,313);
  await db.query("UPDATE findings SET report='' WHERE id=2");
  assert.equal((await searchContext(hostPlanner,{q:'index_only_report_marker'})).items.length,0);
  await db.query('DELETE FROM exploration_nodes WHERE id=3000');
  assert.equal((await searchContext(hostPlanner,{topic:'weak_password'})).items.length,0);
  const count=(await db.query('SELECT count(*) n FROM context_search_documents')).rows[0].n;
  await db.query(readFileSync(new URL('./sql/context-search.sql',import.meta.url),'utf8'));
  assert.equal((await db.query('SELECT count(*) n FROM context_search_documents')).rows[0].n,count);
 });
 await t.test('asset evidence cache survives unrelated changes, invalidates relevant rows, and never leaks rolled-back writes',async()=>{
  await db.query(`ALTER TABLE explorations ADD COLUMN view_revision bigint DEFAULT 1;
   ALTER TABLE tasks ADD COLUMN coverage_enabled boolean DEFAULT true;`);
  clearGraphProjectionCache(db);
  const opts={forWorker:true,localOnly:true};
  await buildGraphOverview(hostPlanner,opts);
  const before=graphProjectionMetrics(db);
  await db.query("UPDATE exploration_nodes SET payload=payload||'{\"summary\":\"unrelated update\"}',content_version=content_version+1 WHERE id=3002; UPDATE explorations SET view_revision=view_revision+1 WHERE id=10");
  await buildGraphOverview(hostPlanner,opts);
  assert.equal(graphProjectionMetrics(db).section_hits,before.section_hits+1);
  const missBefore=graphProjectionMetrics(db).section_misses;
  await db.query("UPDATE exploration_nodes SET payload=payload||'{\"summary\":\"revised relevant evidence\"}',content_version=content_version+1 WHERE id=3001; UPDATE explorations SET view_revision=view_revision+1 WHERE id=10");
  const updated=await buildGraphOverview(hostPlanner,opts);
  assert.equal((updated.recent_facts as any[]).find(n=>n.id===3001).summary,'revised relevant evidence');
  assert.equal(graphProjectionMetrics(db).section_misses,missBefore+1);
  await assert.rejects(db.transaction(async tx=>{
   await tx.query("UPDATE exploration_nodes SET payload=payload||'{\"summary\":\"uncommitted\"}' WHERE id=3001");
   const inside=await buildGraphOverview({...hostPlanner,db:tx},opts);
   assert.equal((inside.recent_facts as any[]).find(n=>n.id===3001).summary,'uncommitted');
   throw new Error('rollback fixture');
  }),/rollback fixture/);
  assert.equal(((await buildGraphOverview(hostPlanner,opts)).recent_facts as any[]).find(n=>n.id===3001).summary,'revised relevant evidence');
  clearGraphProjectionCache(db);
  const concurrent=await Promise.all([buildGraphOverview(hostPlanner,opts),buildGraphOverview(hostPlanner,opts),buildGraphOverview(hostPlanner,opts)]);
  assert.ok(graphProjectionMetrics(db).coalesced>=1);
  (concurrent[0]!.recent_facts as any[])[0].summary='caller mutation';
  assert.notEqual((concurrent[1]!.recent_facts as any[])[0].summary,'caller mutation');
  await db.query('DELETE FROM exploration_anchors WHERE node_id=3001; UPDATE explorations SET view_revision=view_revision+1 WHERE id=10');
  assert.ok(!((await buildGraphOverview(hostPlanner,opts)).recent_facts as any[]).some(n=>n.id===3001));
 });
 await t.test('search index survives independent concurrent writes, rollback and multiple findings per node',async()=>{
  await db.query("INSERT INTO findings(id,task_id,node_id,evidence) VALUES(4000,1,313,'first finding text'),(4001,1,313,'second finding text')");
  const c1=await pool.connect(),c2=await pool.connect();
  try{
   await c1.query('BEGIN');await c2.query('BEGIN');
   await c1.query("UPDATE exploration_nodes SET payload=payload||'{\"detail\":\"concurrent_node_text\"}',content_version=content_version+1 WHERE id=313");
   await c2.query("SET LOCAL lock_timeout='2s'");
   await c2.query("UPDATE findings SET evidence='concurrent_finding_text' WHERE id=4000");
   await c1.query('COMMIT');await c2.query('COMMIT');
  }finally{await c1.query('ROLLBACK');await c2.query('ROLLBACK');c1.release();c2.release();}
  for(const q of ['concurrent_node_text','concurrent_finding_text','second finding text'])assert.equal((await searchContext(hostPlanner,{q})).items[0]!.node_id,313);
  await assert.rejects(db.transaction(async tx=>{
   await tx.query("UPDATE findings SET evidence='rolled_back_search_token' WHERE id=4000");throw new Error('rollback');
  }),/rollback/);
  assert.equal((await searchContext(hostPlanner,{q:'rolled_back_search_token'})).items.length,0);
  assert.equal((await searchContext(hostPlanner,{q:'concurrent_finding_text'})).items[0]!.node_id,313);
  await db.query('DELETE FROM findings WHERE id=4000');
  assert.equal((await searchContext(hostPlanner,{q:'concurrent_finding_text'})).items.length,0);
  assert.equal((await searchContext(hostPlanner,{q:'second finding text'})).items[0]!.node_id,313);
 });
 await t.test('selective queries use the GIN index as the graph grows',async()=>{
  await db.query(`INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload)
   SELECT i,10,'fact','confirmed',jsonb_build_object('summary','ordinary asset observation '||i,'evidence',repeat('ordinary verification result without a distinct conclusion. ',30)||i)
   FROM generate_series(10000,11999) i;
   INSERT INTO exploration_anchors SELECT i,12 FROM generate_series(10000,11999) i;
   INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload) VALUES(12000,10,'fact','confirmed','{"summary":"selected old evidence","evidence":"独特检索标记QZ89"}');
   INSERT INTO exploration_anchors VALUES(12000,12);
   ANALYZE context_search_documents; ANALYZE exploration_nodes; ANALYZE exploration_anchors;`);
  const plan=(await db.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT node_id FROM context_search_documents
   WHERE grams @> context_search_grams('独特检索标记qz89') AND position('独特检索标记qz89' in lower(body))>0`)).rows[0]['QUERY PLAN'][0];
  assert.match(JSON.stringify(plan),/idx_context_search_grams/);
  const start=performance.now(),page=await searchContext(hostPlanner,{q:'独特检索标记QZ89',limit:1});
  assert.equal(page.items[0]!.node_id,12000);
  t.diagnostic(JSON.stringify({indexed_query_ms:plan['Execution Time'],tool_query_ms:performance.now()-start,fixture_nodes:2001,index_plan:plan.Plan['Node Type']}));
 });
 }finally{await pool.end();await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.end();}
});
