import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import os from 'node:os';
import {registerCustomToolRoutes} from './custom-tools.js';
import {assertToolBinding} from '../../agent/tool-registry.js';
import type {Database} from '../../db/index.js';

const body={key:'NewTool',kind:'bash',description:'读取文件',enabled:true,
  exec:{when_to_use:'查看文件时',tool_path:process.execPath,timeout_ms:1000}};

test('rename persists identity and grants, updates trigger references, rejects stale names and conflicts',async t=>{
  let rows=[{key:'old_tool',system:false,registration_id:'original',agents:['worker'],enabled:true},
    {key:'occupied',system:false,registration_id:'other',agents:[],enabled:true},
    {key:'bash',system:true,registration_id:'builtin',agents:['worker'],enabled:true}];
  let triggers=[{id:1,tool_names:'["old_tool","bash"]'},{id:2,tool_names:'old_tool,other'},{id:3,tool_names:'["old_tool_extra"]'}];
  const db={platform:()=>({getSetting:async()=>''}),transaction:async(fn:any)=>{
    const saved=structuredClone({rows,triggers});try{return await fn(db);}catch(error){rows=saved.rows;triggers=saved.triggers;throw error;}
  },query:async(sql:string,args:any[])=>{
    if(sql.startsWith('SELECT system')||sql.startsWith('SELECT enabled'))return {rows:rows.filter(r=>r.key===args[0])};
    if(sql.startsWith('UPDATE tools')){
      const row=rows.find(r=>r.key===args[0]&&r.registration_id===args[6]&&!r.system);
      if(!row)return {rows:[]};
      if(rows.some(r=>r!==row&&r.key===args[7]))throw Object.assign(new Error('duplicate'),{code:'23505'});
      Object.assign(row,{key:args[7],description:args[1],schema:JSON.parse(args[2]),enabled:args[3],kind:args[4],exec:JSON.parse(args[5])});
      return {rows:[{key:row.key}]};
    }
    if(sql.startsWith('SELECT id,tool_names'))return {rows:triggers};
    if(sql.startsWith('UPDATE agent_triggers')){triggers.find(r=>r.id===args[0])!.tool_names=args[1];return {rows:[]};}
    throw new Error(sql);
  }} as unknown as Database;
  const app=Fastify();app.decorate('db',db);app.decorate('dataDir',os.tmpdir());registerCustomToolRoutes(app);t.after(()=>app.close());
  const update=(old:string,payload:unknown)=>app.inject({method:'PUT',url:'/api/tools/custom/'+old,payload:payload as any});
  const renamed=await update('old_tool',body);assert.equal(renamed.statusCode,200,renamed.body);assert.equal(renamed.json().key,'NewTool');
  const row=rows.find(r=>r.key==='NewTool')!;assert.equal(row.registration_id,'original');assert.deepEqual(row.agents,['worker']);
  assert.deepEqual(triggers.map(r=>r.tool_names),['["NewTool","bash"]','NewTool,other','["old_tool_extra"]']);
  await assertToolBinding(db,'worker','NewTool','original');
  await assert.rejects(assertToolBinding(db,'worker','old_tool','original'),/重命名/);
  const conflict=await update('NewTool',{...body,key:'occupied'});assert.equal(conflict.statusCode,409);assert.ok(rows.some(r=>r.key==='NewTool'));
  assert.equal((await update('NewTool',{...body,key:'bash'})).statusCode,409);
  assert.equal((await update('bash',body)).statusCode,400);
  assert.equal((await update('old_tool',body)).statusCode,404);
  for(const key of ['',null,12,'has space','-bad','x'.repeat(129)])assert.equal((await update('NewTool',{...body,key})).statusCode,400);
  assert.equal((await update('NewTool',{...body,key:'NEWTOOL'})).statusCode,200);
  const {key,...legacy}=body;assert.equal((await update('NEWTOOL',legacy)).statusCode,200);
});

test('PostgreSQL enforces rename uniqueness and keeps role grants atomically',{skip:process.env.FATE_TEST_POSTGRES!=='1'},async()=>{
  const {default:pg}=await import('pg');const {postgresDSN}=await import('../../config/index.js');
  const client=new pg.Client({connectionString:postgresDSN().dsn});await client.connect();
  const app=Fastify();
  try{
    await client.query(`BEGIN; SET LOCAL search_path=pg_temp;
      CREATE TEMP TABLE tools(key text PRIMARY KEY,system boolean,registration_id text,agents jsonb,enabled boolean,description text,schema jsonb,kind text,exec jsonb);
      CREATE TEMP TABLE agent_triggers(id int PRIMARY KEY,tool_names text);
      INSERT INTO tools VALUES ('Old',false,'same','["worker"]',true,'','{}','bash','{}'),('Taken',true,'other','[]',true,'','{}','builtin','{}');
      INSERT INTO agent_triggers VALUES (1,'["Old","bash"]');`);
    const db={query:(sql:string,args:unknown[])=>client.query(sql,args),transaction:async(fn:any)=>{
      await client.query('SAVEPOINT rename_test');try{const result=await fn(db);await client.query('RELEASE SAVEPOINT rename_test');return result;}
      catch(error){await client.query('ROLLBACK TO SAVEPOINT rename_test');throw error;}
    }} as unknown as Database;
    app.decorate('db',db);app.decorate('dataDir',os.tmpdir());registerCustomToolRoutes(app);
    const put=(key:string,next:string)=>app.inject({method:'PUT',url:'/api/tools/custom/'+key,payload:{...body,key:next}});
    assert.equal((await put('Old','New')).statusCode,200);
    assert.equal((await put('New','Taken')).statusCode,409);
    const row=(await client.query("SELECT key,agents,registration_id FROM tools WHERE registration_id='same'")).rows[0];
    assert.deepEqual(row,{key:'New',agents:['worker'],registration_id:'same'});
    assert.equal((await client.query('SELECT tool_names FROM agent_triggers')).rows[0].tool_names,'["New","bash"]');
  }finally{await app.close();await client.query('ROLLBACK');await client.end();}
});
