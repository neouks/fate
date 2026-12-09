import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import {postgresDSN} from '../../config/index.js';
import {Database} from '../../db/index.js';
import {roleResources,skillReadAccess} from '../../agent/resources.js';
import {assertMcpAccess} from '../../agent/mcp-access.js';
import {registerAgentToolAccessRoutes} from './agent-tool-access.js';
import {registerSkillMgmtRoutes} from './skills-mgmt.js';

test('unified resource authorization (isolated PostgreSQL schema)',{skip:process.env.FATE_TEST_DB!=='1',timeout:60_000},async t=>{
 const schema='resource_access_test_'+randomUUID().replaceAll('-','');
 const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();
 await admin.query(`CREATE SCHEMA ${schema}`);
 const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema} -c lock_timeout=5s`}));
 const root=await mkdtemp(join(tmpdir(),'fate-resource-access-'));
 const app=Fastify();
 t.after(async()=>{await app.close();await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();await rm(root,{recursive:true,force:true});});
 await db.query(await readFile(new URL('../../db/sql/schema.sql',import.meta.url),'utf8'));
 await db.query("INSERT INTO agents(key,name,role) VALUES('main','Main','main'),('worker','Worker','worker'),('retester','Legacy','assistant')");
 const agentID=(await db.query("SELECT id FROM agents WHERE key='main'")).rows[0]!.id;
 const serverID=Number((await db.query("INSERT INTO mcp_servers(name,transport,url) VALUES('synthetic','http','http://127.0.0.1:1/never-connect') RETURNING id")).rows[0]!.id);
 const registration=(await db.query("INSERT INTO tools(key,kind,agents) VALUES('read','builtin','[]') RETURNING registration_id")).rows[0]!.registration_id;
 for(const name of ['sample','hidden']){
  await mkdir(join(root,name));
  await writeFile(join(root,name,'SKILL.md'),`---\nname: ${name}\ndescription: Synthetic authorization fixture\n${name==='hidden'?'disable-model-invocation: true\n':''}---\nRead-only fixture.\n`);
 }
 app.decorate('db',db);app.decorate('skillsRoot',root);
 registerAgentToolAccessRoutes(app);registerSkillMgmtRoutes(app);
 const patch=(changes:unknown[],key='main')=>app.inject({method:'PATCH',url:`/api/agents/${key}/tool-access`,payload:{changes}});
 const read=async(key='main')=>{const r=await app.inject(`/api/agents/${key}/tool-access`);assert.equal(r.statusCode,200,r.body);return r.json();};
 const grant=(mode:string)=>({kind:'mcp',server_id:serverID,mode});
 const skill=(enabled:boolean,name='sample')=>({kind:'skill',name,enabled});
 const assertOK=(r:{statusCode:number;body:string})=>assert.equal(r.statusCode,200,r.body);

 await t.test('empty MCP catalog can be granted; future tools inherit; revoke removes runtime entry',async()=>{
  assert.equal((await read()).mcp[0].scope,'none');
  assertOK(await patch([grant('all')]));
  const empty=await read();assert.equal(empty.mcp[0].scope,'all');assert.deepEqual(empty.mcp[0].tools,[]);
  assert.equal((await roleResources(db,'main')).mcpEntries?.[0]?.config.exposure,'direct');
  await assertMcpAccess(db,'main','synthetic','tools/list');
  await assertMcpAccess(db,'main','synthetic','tools/call','future');
  await db.query("INSERT INTO mcp_tools_cache(server_id,tool_name) VALUES($1,'future')",[serverID]);
  assert.equal((await read()).mcp[0].tools[0].available,true);
  assert.equal((await read('worker')).mcp[0].scope,'none');
  assertOK(await patch([grant('none')]));
  assert.deepEqual((await roleResources(db,'main')).mcpEntries,[]);
  await assert.rejects(assertMcpAccess(db,'main','synthetic','tools/call','future'),/解除角色绑定/);
  await assert.rejects(assertMcpAccess(db,'main','synthetic','tools/list'),/解除角色绑定/);
 });

 await t.test('legacy selected tools and exclusions survive reads; conversion to whole service is explicit',async()=>{
  assertOK(await patch([{kind:'mcp_tool',server_id:serverID,tool:'future',enabled:true}]));
  assert.equal((await read()).mcp[0].scope,'partial');
  const selected=(await roleResources(db,'main')).mcpEntries?.[0]?.config;
  assert.equal(selected?.exposure,'hidden');assert.deepEqual(selected?.toolExposure,{future:'direct'});
  await assertMcpAccess(db,'main','synthetic','tools/list');
  await assertMcpAccess(db,'main','synthetic','tools/call','future');
  await assert.rejects(assertMcpAccess(db,'main','synthetic','tools/call','not-granted'),/解除角色绑定/);
  await assert.rejects(assertMcpAccess(db,'main','synthetic','resources/list'),/解除角色绑定/);
  assertOK(await patch([grant('all'),{kind:'mcp_tool',server_id:serverID,tool:'future',enabled:false}]));
  const partial=(await read()).mcp[0];assert.equal(partial.scope,'partial');assert.equal(partial.tools[0].bound,false);
  assert.deepEqual((await roleResources(db,'main')).mcpEntries?.[0]?.config.toolExposure,{future:'hidden'});
  await assert.rejects(assertMcpAccess(db,'main','synthetic','tools/call','future'),/解除角色绑定/);
  assertOK(await patch([grant('all')]));
  assert.equal((await read()).mcp[0].scope,'all');assert.equal((await read()).mcp[0].tools[0].bound,true);
  await assertMcpAccess(db,'main','synthetic','tools/call','future');
  await assertMcpAccess(db,'main','synthetic','resources/list');
  assert.equal((await db.query("SELECT count(*) n FROM agent_visibility WHERE agent_id=$1",[agentID])).rows[0]!.n,'1');
 });

 await t.test('global server and Agent disable override grants; service block overrides single-tool grant',async()=>{
  await db.query('UPDATE mcp_servers SET enabled=false WHERE id=$1',[serverID]);
  await assert.rejects(assertMcpAccess(db,'main','synthetic','tools/call','future'),/解除角色绑定/);
  await db.query('UPDATE mcp_servers SET enabled=true WHERE id=$1',[serverID]);
  await db.query("UPDATE agents SET enabled=false WHERE key='main'");
  await assert.rejects(assertMcpAccess(db,'main','synthetic','tools/list'),/解除角色绑定/);
  await db.query("UPDATE agents SET enabled=true WHERE key='main'");
  await db.query("UPDATE agent_visibility SET enabled=false WHERE agent_id=$1 AND mcp_tool_name=''",[agentID]);
  await db.query("INSERT INTO agent_visibility(agent_id,resource_kind,resource_id,mcp_tool_name,enabled) VALUES($1,'mcp',$2,'future',true)",[agentID,serverID]);
  assert.equal((await read()).mcp[0].scope,'none');
  await assert.rejects(assertMcpAccess(db,'main','synthetic','tools/call','future'),/解除角色绑定/);
 });

 await t.test('mixed-resource batch rolls back entirely on invalid skill or stale tool identity',async()=>{
  assertOK(await patch([grant('none')]));
  assert.equal((await patch([grant('all'),skill(true,'missing')])).statusCode,409);
  assert.equal((await read()).mcp[0].scope,'none');
  assert.equal((await patch([skill(true),{kind:'tool',key:'read',registration_id:randomUUID(),enabled:true}])).statusCode,409);
  assert.equal((await read()).skills.find((s:{name:string})=>s.name==='sample').bound,false);
  assert.equal((await patch([skill(true,'../outside')])).statusCode,400);
  assert.equal((await patch([{kind:'mcp',server_id:999999,mode:'all'}])).statusCode,404);
  assert.equal((await patch([grant('all')],'retester')).statusCode,400);
  assertOK(await patch([grant('none')],'retester'));
 });

 await t.test('old Skill routes share validation; revocation is persistent and enforced on reads',async()=>{
  assertOK(await app.inject({method:'POST',url:'/api/visibility/skill/toggle',payload:{agent_id:'main',skill_name:'sample',visible:true}}));
  const options={cwd:root,skillsDir:root,allowedSkills:['sample']};
  const file=join(root,'sample','SKILL.md');
  assert.equal(await skillReadAccess(db,String(agentID),options,file),'document');
  const bulk=(names:string[])=>app.inject({method:'PUT',url:'/api/agents/main/visibility',payload:{skill:names}});
  assert.equal((await bulk(['missing'])).statusCode,409);
  assert.equal((await read()).skills.find((s:{name:string})=>s.name==='sample').bound,true);
  assertOK(await bulk([]));
  // Startup's builtin seeding must not resurrect an explicit revocation.
  await db.query('INSERT INTO agent_skill_visibility(agent_id,skill_name,enabled) VALUES($1,$2,true) ON CONFLICT DO NOTHING',[agentID,'sample']);
  assert.equal((await db.query('SELECT enabled FROM agent_skill_visibility WHERE agent_id=$1 AND skill_name=$2',[agentID,'sample'])).rows[0]!.enabled,false);
  assert.equal(await skillReadAccess(db,String(agentID),options,file),'disabled');
  assert.deepEqual((await roleResources(db,'main',root)).allowedSkills,[]);
  assert.equal((await app.inject({method:'POST',url:'/api/visibility/skill/toggle',payload:{agent_id:'main',skill_name:'sample',visible:'true'}})).statusCode,400);
 });

 await t.test('missing granted Skill stays revocable; PI hidden Skill is distinguished from model-visible Skill',async()=>{
  assertOK(await patch([skill(true),skill(true,'hidden')]));
  const hidden=(await read()).skills.find((s:{name:string})=>s.name==='hidden');
  assert.equal(hidden.loadable,true);assert.equal(hidden.model_visible,false);
  await rm(join(root,'sample'),{recursive:true});
  const missing=(await read()).skills.find((s:{name:string})=>s.name==='sample');
  assert.equal(missing.bound,true);assert.equal(missing.loadable,false);assert.equal(missing.available,false);
  assertOK(await patch([skill(false)]));
  assert.equal((await read()).skills.some((s:{name:string})=>s.name==='sample'),false);
 });

 await t.test('concurrent grants to a shared tool do not overwrite other Agents',async()=>{
  const change={kind:'tool',key:'read',registration_id:registration,enabled:true};
  const results=await Promise.all([patch([change]),patch([change],'worker')]);results.forEach(assertOK);
  assert.deepEqual((await db.query("SELECT agents FROM tools WHERE key='read'")).rows[0]!.agents.sort(),['main','worker']);
  assertOK(await patch([{...change,enabled:false}]));
  assert.deepEqual((await db.query("SELECT agents FROM tools WHERE key='read'")).rows[0]!.agents,['worker']);
 });
});
