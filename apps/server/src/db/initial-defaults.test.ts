import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {Database} from './index.js';
import {seedBuiltins} from './platform.js';
import {NATIVE_TOOLS} from '../agent/native-tools.js';
import {previewRoleTools} from '../agent/tool-catalog.js';
import {systemRolePrompt,hostProtocol} from '../agent/prompts.js';
import {ConversationService} from '../engine/conversations.js';
import {registerConversationRoutes} from '../http/routes/conversations.js';
import {applyInitialDefaults,prepareInitialDefaults,INITIAL_DEFAULTS_KEY,INITIAL_SETTINGS,INITIAL_MCP_AGENTS,INITIAL_SKILL_AGENTS} from './initial-defaults.js';

test('platform initialization defaults (isolated PostgreSQL schema)',{skip:process.env.FATE_TEST_DB!=='1',timeout:60_000},async t=>{
  const schema='initial_defaults_'+randomUUID().replaceAll('-','');
  const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema} -c lock_timeout=5s`}));
  t.after(async()=>{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
  await db.query(await readFile(new URL('./sql/retire-approvals.sql',import.meta.url),'utf8'));
  await db.query(await readFile(new URL('./sql/schema.sql',import.meta.url),'utf8'));
  await db.query(await readFile(new URL('./sql/dictionaries.sql',import.meta.url),'utf8'));
  const marker=async()=>(await db.query('SELECT value FROM settings WHERE key=$1',[INITIAL_DEFAULTS_KEY])).rows[0]?.value;
  const snapshot=async()=>({
    settings:(await db.query('SELECT key,value FROM settings ORDER BY key')).rows,
    mcp:(await db.query('SELECT * FROM mcp_servers ORDER BY id')).rows,
    grants:(await db.query('SELECT * FROM agent_visibility ORDER BY agent_id,resource_kind,resource_id,mcp_tool_name')).rows,
    skills:(await db.query('SELECT * FROM agent_skill_visibility ORDER BY agent_id,skill_name')).rows,
  });
  await t.test('fresh full builtin initialization enables current MCP and Skill bindings',async()=>{
    await seedBuiltins(db);
    assert.equal(await marker(),'done');
    const settings=(await db.query('SELECT key,value FROM settings')).rows;
    for(const [key,value] of Object.entries(INITIAL_SETTINGS))assert.equal(settings.find(r=>r.key===key)?.value,value,key);
    const servers=(await db.query('SELECT name,enabled FROM mcp_servers ORDER BY name')).rows;
    assert.deepEqual(servers,[{name:'chrome-devtools',enabled:true},{name:'playwright',enabled:true}]);
    const grants=(await db.query(`SELECT a.key,m.name,v.enabled,v.mcp_tool_name FROM agent_visibility v
      JOIN agents a ON a.id=v.agent_id JOIN mcp_servers m ON m.id=v.resource_id WHERE v.resource_kind='mcp'`)).rows;
    assert.equal(grants.length,INITIAL_MCP_AGENTS.length*2);
    assert.ok(grants.every(r=>r.enabled&&r.mcp_tool_name===''&&INITIAL_MCP_AGENTS.includes(String(r.key))));
    const skills=(await db.query(`SELECT a.key,v.skill_name,v.enabled FROM agent_skill_visibility v JOIN agents a ON a.id=v.agent_id`)).rows;
    assert.equal(skills.length,INITIAL_SKILL_AGENTS.length*2);
    assert.ok(skills.every(r=>r.enabled&&INITIAL_SKILL_AGENTS.includes(String(r.key))));
    assert.equal(settings.some(r=>r.key==='auth.password_hash'),false);
    assert.equal((await db.query('SELECT count(*) FROM dictionary_entries')).rows[0]!.count,'8956');
    const search=JSON.parse(String(settings.find(r=>r.key==='pi_web_access_config_v1')!.value));
    assert.deepEqual(search.sources,['exa']);assert.equal(search.default_source,'auto');assert.deepEqual(search.keys,{});
    const searchTools=(await db.query("SELECT key,enabled,agents FROM tools WHERE key=ANY($1::text[])",[['web_search','fetch_content','get_search_content']])).rows;
    assert.equal(searchTools.length,3);
    assert.ok(searchTools.every(tool=>tool.enabled&&['planner','worker','mainagent'].every(role=>(tool.agents as string[]).includes(role))));
    const pi=await db.platform().getAgentByKey('pi');
    assert.equal(pi?.name,'Pi Agent');assert.equal(pi?.builtin,true);assert.equal(pi?.interactiveShell,false);
    assert.equal(await systemRolePrompt(db,'pi'),'');assert.equal(hostProtocol('pi'),'');
    const preview=await previewRoleTools(db,'pi',false);
    assert.deepEqual([...preview.resident].sort(),[...NATIVE_TOOLS].sort());
    assert.deepEqual(preview.mcp.servers,[]);
  });
  await t.test('restart preserves edited settings, disabled services, deleted bindings and Skill revocation',async()=>{
    await db.query("UPDATE settings SET value='false' WHERE key='llm_record'");
    await db.query("UPDATE settings SET value='{\"sources\":[\"duckduckgo\"],\"default_source\":\"duckduckgo\",\"keys\":{},\"proxy\":\"\",\"searxng_url\":\"\"}' WHERE key='pi_web_access_config_v1'");
    await db.query("UPDATE tools SET enabled=false WHERE key='web_search'");
    await db.query("UPDATE mcp_servers SET enabled=false WHERE name='playwright'");
    await db.query("DELETE FROM agent_visibility WHERE agent_id=(SELECT id FROM agents WHERE key='worker')");
    await db.query("UPDATE agent_skill_visibility SET enabled=false WHERE skill_name='api-recon'");
    const before=await snapshot();await seedBuiltins(db);
    assert.deepEqual(await snapshot(),before);
    await db.platform().deleteMCP(Number((await db.query("SELECT id FROM mcp_servers WHERE name='chrome-devtools'")).rows[0]!.id));
    const deleted=await snapshot();await seedBuiltins(db);assert.deepEqual(await snapshot(),deleted);
  });
  await t.test('existing installation is marked and never receives new default grants',async()=>{
    await db.query('DELETE FROM settings WHERE key=$1',[INITIAL_DEFAULTS_KEY]);
    const before=await snapshot();await prepareInitialDefaults(db);assert.equal(await marker(),'existing');
    await applyInitialDefaults(db);
    const after=await snapshot();after.settings=after.settings.filter(r=>r.key!==INITIAL_DEFAULTS_KEY);
    assert.deepEqual(after,before);
  });
  await t.test('Pi Agent upgrade grants native tools once and preserves later revocations',async()=>{
    await db.query("DELETE FROM settings WHERE key='pi_agent_native_tools_v1'");
    await db.query("UPDATE tools SET agents=agents-'pi'");
    await seedBuiltins(db);
    assert.deepEqual((await db.query("SELECT key FROM tools WHERE agents ? 'pi' ORDER BY key")).rows.map(r=>r.key),[...NATIVE_TOOLS].sort());
    await db.query("UPDATE tools SET agents=agents-'pi' WHERE key='bash'");
    await seedBuiltins(db);
    assert.equal((await db.query("SELECT agents ? 'pi' AS bound FROM tools WHERE key='bash'")).rows[0]!.bound,false);
    await db.platform().savePrompt((await db.platform().getAgentByKey('pi'))!.id,'User-defined rules','','user');
    assert.equal(await systemRolePrompt(db,'pi'),'User-defined rules');
    await db.platform().savePrompt((await db.platform().getAgentByKey('pi'))!.id,'','','user');
    assert.equal(await systemRolePrompt(db,'pi'),'');
  });
  await t.test('new conversation API defaults to Pi while explicit choices remain unchanged',async()=>{
    const app=Fastify();
    const conversations=new ConversationService(db,undefined as never,'/unused',undefined as never);
    app.decorate('db',db);app.decorate('engine',{conversations});
    registerConversationRoutes(app);
    try{
      for(const [payload,expected] of [[{},'pi'],[{agent_key:'auto'},'auto']] as const){
        const response=await app.inject({method:'POST',url:'/api/conversations',payload});
        assert.equal(response.statusCode,201,response.body);assert.equal(response.json().agent_key,expected);
      }
      assert.equal((await app.inject({method:'POST',url:'/api/conversations',payload:{agent_key:''}})).statusCode,400);
      await db.query("UPDATE agents SET enabled=false WHERE key='pi'");
      assert.equal((await app.inject({method:'POST',url:'/api/conversations',payload:{}})).statusCode,400);
      await db.query("UPDATE agents SET enabled=true WHERE key='pi'");
    }finally{await app.close();}
  });
  await t.test('pending first initialization rolls back atomically and resumes, preserving explicit choices',async()=>{
    await db.query("UPDATE settings SET value='pending' WHERE key=$1",[INITIAL_DEFAULTS_KEY]);
    await db.query(`CREATE FUNCTION reject_default_skill() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture interruption'; END $$;
      CREATE TRIGGER reject_default_skill BEFORE INSERT ON agent_skill_visibility FOR EACH ROW EXECUTE FUNCTION reject_default_skill()`);
    const before=await snapshot();await assert.rejects(applyInitialDefaults(db),/fixture interruption/);
    assert.deepEqual(await snapshot(),before);assert.equal(await marker(),'pending');
    await db.query('DROP TRIGGER reject_default_skill ON agent_skill_visibility');
    await prepareInitialDefaults(db);assert.equal(await marker(),'pending');
    await Promise.all([applyInitialDefaults(db),applyInitialDefaults(db)]);assert.equal(await marker(),'done');
    assert.equal((await db.query("SELECT value FROM settings WHERE key='llm_record'")).rows[0]!.value,'false');
    assert.equal((await db.query("SELECT enabled FROM mcp_servers WHERE name='playwright'")).rows[0]!.enabled,false);
    assert.ok((await db.query("SELECT enabled FROM agent_skill_visibility WHERE skill_name='api-recon'")).rows.every(r=>r.enabled===false));
  });
});
