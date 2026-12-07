import assert from 'node:assert/strict';
import test from 'node:test';
import {migrateCommandDefinition,migrateCustomBashTools} from './custom-bash-migration.js';
import type {Database} from './index.js';

test('legacy commands retain usage and timeout while switching to complete commands',()=>{
  const old={kind:'command',description:'读取文件',exec:{command:'cat {file}',when_to_use:'读取日志时',timeout_ms:15000,args:['-n']}};
  const next=migrateCommandDefinition(old);
  assert.equal(next.kind,'bash');assert.match(next.description,/cat \{file\}/);
  assert.match(next.description,/-n/);assert.equal(next.exec.when_to_use,'读取日志时');
  assert.equal(next.exec.timeout_ms,15000);assert.deepEqual(next.schema.required,['command']);
  assert.equal(old.exec.command,'cat {file}');
  assert.equal(migrateCommandDefinition({kind:'shell',description:'',exec:{executable:'/bin/bash'}}).exec.timeout_ms,30000);
});

test('migration archives old rows, retains identity and grants, and is idempotent',async()=>{
  const row={key:'read_log',kind:'shell',description:'读取日志',exec:{executable:'cat',directory:'/old'},schema:{old:true},enabled:false,agents:['worker'],registration_id:'stable'};
  let archive:unknown;
  const db={transaction:async(fn:any)=>fn(db),query:async(sql:string,args?:unknown[])=>{
    if(sql.startsWith('SELECT *'))return {rows:row.kind==='shell'?[structuredClone(row)]:[]};
    if(sql.startsWith('INSERT'))archive??=JSON.parse(args![1] as string);
    if(sql.startsWith('UPDATE'))Object.assign(row,{kind:'bash',description:args![1],schema:JSON.parse(args![2] as string),exec:JSON.parse(args![3] as string)});
    return {rows:[]};
  }} as unknown as Database;
  const before=structuredClone(row);
  await migrateCustomBashTools(db);
  assert.deepEqual(archive,before);assert.equal(row.enabled,false);assert.deepEqual(row.agents,['worker']);assert.equal(row.registration_id,'stable');
  const after=structuredClone(row);await migrateCustomBashTools(db);assert.deepEqual(row,after);
});

// Opt-in integration test: session-local tables only; never mutate live tools/settings.
test('PostgreSQL migrates old and current schemas without deleting tools', {skip:process.env.FATE_TEST_POSTGRES!=='1'}, async()=>{
  const {default:pg}=await import('pg');
  const {postgresDSN}=await import('../config/index.js');
  const {readFile}=await import('node:fs/promises');
  const source=await readFile(new URL('./sql/schema.sql',import.meta.url),'utf8');
  const sql=source.slice(source.indexOf('-- Keep legacy user metadata'),source.indexOf('DROP TRIGGER IF EXISTS trg_tools_upd'));
  const client=new pg.Client({connectionString:postgresDSN().dsn});await client.connect();
  try {
    for(const legacy of [true,false]){
      await client.query('BEGIN');
      try {
        await client.query('SET LOCAL search_path=pg_temp');
        await client.query(`CREATE TEMP TABLE settings(key text PRIMARY KEY,value text);
          CREATE TEMP TABLE tools(key text PRIMARY KEY,system boolean,kind text,description text,exec jsonb,schema jsonb,enabled boolean,agents jsonb${legacy?',executable text,directory text,usage_help text,when_to_use text':''});`);
        await client.query(`INSERT INTO tools(key,system,kind,description,exec,schema,enabled,agents) VALUES
          ('old_command',false,'command','读取文件','{"command":"cat {file}","timeout_ms":12000}','{"old":true}',false,'["worker"]'),
          ('old_shell',false,'shell','旧 Shell','{}','{}',true,'["planner"]'),
          ('keep_http',false,'http','HTTP','{}','{}',true,'[]');`);
        if(legacy)await client.query("UPDATE tools SET executable='cat',directory='/old',usage_help='查看文件',when_to_use='读取日志时' WHERE key='old_shell'");
        await client.query(sql);
        const db={query:(q:string,args?:unknown[])=>client.query(q,args),transaction:async(fn:any)=>fn(db)} as unknown as Database;
        await migrateCustomBashTools(db);
        const rows=(await client.query('SELECT * FROM tools ORDER BY key')).rows;
        assert.equal(rows.length,3);
        assert.equal(rows.find(r=>r.key==='keep_http').kind,'http');
        const command=rows.find(r=>r.key==='old_command');
        assert.equal(command.kind,'bash');assert.equal(command.enabled,false);assert.deepEqual(command.agents,['worker']);
        assert.equal(command.exec.timeout_ms,12000);assert.deepEqual(command.schema.required,['command']);
        const shell=rows.find(r=>r.key==='old_shell');assert.equal(shell.kind,'bash');
        if(legacy){assert.match(shell.description,/cat/);assert.equal(shell.exec.when_to_use,'读取日志时');}
        const archives=(await client.query('SELECT value FROM settings')).rows.map(r=>JSON.parse(r.value));
        assert.equal(archives.length,2);
        if(legacy)assert.equal(archives.find(r=>r.key==='old_shell').exec.directory,'/old');
        await client.query(sql);await migrateCustomBashTools(db);
        assert.deepEqual((await client.query('SELECT * FROM tools ORDER BY key')).rows,rows);
      } finally {await client.query('ROLLBACK');}
    }
  } finally {await client.end();}
});
