import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import {postgresDSN} from '../../config/index.js';
import {Database} from '../../db/index.js';
import {registerAgentToolAccessRoutes} from './agent-tool-access.js';

test('resource-side authorization shares existing grants and commits atomically', {
 skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:30_000,
},async t=>{
 const schema='resource_access_'+randomUUID().replaceAll('-','');
 const connectionString=postgresDSN().dsn;
 const admin=new pg.Client({connectionString});
 await admin.connect();
 await admin.query('CREATE SCHEMA '+schema);
 const db=new Database(new pg.Pool({connectionString,options:'-c search_path='+schema}));
 const root=await mkdtemp(join(tmpdir(),'fate-resource-access-'));
 const app=Fastify();
 t.after(async()=>{
  try {
   await app.close();
   await db.close();
   await admin.query('DROP SCHEMA '+schema+' CASCADE');
  } finally {
   await admin.end();
   await rm(root,{recursive:true,force:true});
  }
 });
 app.decorate('db',db);
 app.decorate('skillsRoot',root);
 registerAgentToolAccessRoutes(app);

 await mkdir(join(root,'fixture'));
 await writeFile(join(root,'fixture','SKILL.md'),'---\nname: fixture\ndescription: Fixture skill\n---\nFixture.');
 const registration=randomUUID();
 await db.query(`
  CREATE TABLE agents(id bigint PRIMARY KEY,key text UNIQUE,name text,enabled boolean);
  CREATE TABLE tools(key text PRIMARY KEY,kind text,registration_id uuid,agents jsonb,enabled boolean,description text);
  CREATE TABLE mcp_servers(id bigint PRIMARY KEY,name text,enabled boolean);
  CREATE TABLE mcp_tools_cache(server_id bigint,tool_name text,description text);
  CREATE TABLE agent_visibility(agent_id bigint,resource_kind text,resource_id bigint,mcp_tool_name text,enabled boolean,
   PRIMARY KEY(agent_id,resource_kind,resource_id,mcp_tool_name));
  CREATE TABLE agent_skill_visibility(agent_id bigint,skill_name text,enabled boolean,PRIMARY KEY(agent_id,skill_name));
  INSERT INTO agents VALUES (1,'planner','Planner',true),(2,'worker','Worker',true),(3,'mainagent','Main Agent',true);
  INSERT INTO mcp_servers VALUES (1,'fixture',true);
  INSERT INTO mcp_tools_cache VALUES (1,'first','First fixture tool'),(1,'second','Second fixture tool');
  INSERT INTO agent_visibility VALUES (1,'mcp',1,'first',true);
 `);
 await db.query("INSERT INTO tools VALUES ('fixture','http',$1,'[]',true,'Custom fixture description')",[registration]);
 const change=(agent_id:string,previous='none',enabled=true)=>({agent_id,previous,enabled});
 const patch=(path:string,changes:ReturnType<typeof change>[],registration_id?:string)=>
  app.inject({method:'PATCH',url:'/api/resource-access/'+path,payload:{changes,registration_id}});
 const matrix=(kind:string)=>app.inject({method:'GET',url:'/api/resource-access/matrix/'+kind});
 const batch=(updates:unknown[])=>app.inject({method:'PATCH',url:'/api/resource-access/matrix',payload:{updates}});
 const scopes=async (path:string)=>{
  const response=await app.inject({method:'GET',url:'/api/resource-access/'+path});
  assert.equal(response.statusCode,200,response.body);
  return response.json().agents.map((agent:{scope:string})=>agent.scope);
 };

 assert.deepEqual(await scopes('mcp/1'),['partial','none','none']);
 const mcpDetails=await app.inject({method:'GET',url:'/api/resource-access/mcp/1'});
 assert.equal(mcpDetails.statusCode,200,mcpDetails.body);
 assert.deepEqual(mcpDetails.json().agents[0].mcp_tools,['first']);
 assert.deepEqual(mcpDetails.json().mcp_tools.map((tool:{name:string})=>tool.name),['first','second']);
 const mcpMatrix=await matrix('mcp');
 assert.equal(mcpMatrix.statusCode,200,mcpMatrix.body);
 assert.equal(mcpMatrix.json().resources[0].grants['1'].scope,'partial');
 assert.equal((await patch('mcp/1',[change('2'),change('3')])).statusCode,200);
 assert.deepEqual(await scopes('mcp/1'),['partial','all','all']);
 assert.deepEqual((await db.query('SELECT mcp_tool_name,enabled FROM agent_visibility WHERE agent_id=1')).rows,[
  {mcp_tool_name:'first',enabled:true},
 ]);
 assert.equal((await patch('mcp/1',[change('1','partial',true)])).statusCode,200);
 assert.deepEqual(await scopes('mcp/1'),['all','all','all']);
 assert.equal((await patch('mcp/1',[change('1','all',false)])).statusCode,200);
 assert.deepEqual(await scopes('mcp/1'),['none','all','all']);

 assert.equal((await patch('tool/fixture',[change('2')],randomUUID())).statusCode,409);
 assert.equal((await patch('tool/fixture',[change('2'),change('3')],registration)).statusCode,200);
 assert.equal((await patch('tool/fixture',[change('1'),change('2')],registration)).statusCode,409);
 assert.deepEqual(await scopes('tool/fixture'),['none','all','all']);
 const fromAgent=await app.inject({method:'PATCH',url:'/api/agents/worker/tool-access',payload:{
  changes:[{kind:'tool',key:'fixture',registration_id:registration,enabled:false}],
 }});
 assert.equal(fromAgent.statusCode,200);
 assert.deepEqual(await scopes('tool/fixture'),['none','none','all']);

 assert.equal((await patch('skill/fixture',[change('1'),change('2')])).statusCode,200);
 const conflictingBatch=[
  {kind:'mcp',id:'1',changes:[change('3','all',false)]},
  {kind:'skill',id:'fixture',changes:[change('1')]},
  {kind:'tool',id:'fixture',registration_id:registration,changes:[change('1')]},
 ];
 assert.equal((await batch(conflictingBatch)).statusCode,409);
 assert.deepEqual(await scopes('mcp/1'),['none','all','all']);
 assert.deepEqual(await scopes('tool/fixture'),['none','none','all']);
 conflictingBatch[1]!.changes=[change('1','all',false)];
 assert.equal((await batch(conflictingBatch)).statusCode,200);
 for(const kind of ['tool','mcp','skill']){
  const result=await matrix(kind);
  assert.equal(result.statusCode,200,result.body);
  const expected=kind==='tool'?['all','none','all']:kind==='mcp'?['none','all','none']:['none','all','none'];
  assert.deepEqual(Object.values(result.json().resources[0].grants).map((grant:any)=>grant.scope),expected);
  if(kind==='tool'){
   assert.equal(result.json().resources[0].tool_kind,'http');
   assert.equal(result.json().resources[0].description,'Custom fixture description');
  }
 }
 await rm(join(root,'fixture'),{recursive:true});
 assert.equal((await patch('skill/fixture',[change('3')])).statusCode,409);
 assert.equal((await patch('skill/fixture',[change('2','all',false)])).statusCode,200);
 assert.deepEqual(await scopes('skill/fixture'),['none','none','none']);
});
