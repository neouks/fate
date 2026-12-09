import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {Database} from '../db/index.js';
import {postgresDSN} from '../config/index.js';
import {ROLE_PROMPTS,seedBuiltinPrompts,WORKER_WRAPUP,WORKER_TASK_TIMEOUT_WRAPUP} from './prompts.js';

test('prompt initialization creates current defaults once and preserves existing configuration',
  {skip:process.env.FATE_TEST_DB!=='1'},async t=>{
  const schema='prompt_init_'+randomUUID().replaceAll('-','');
  const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema}`}));
  t.after(async()=>{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
  await db.query(`CREATE TABLE agents(id BIGSERIAL PRIMARY KEY,key TEXT UNIQUE,current_prompt_id BIGINT,
    wrapup_prompt TEXT NOT NULL DEFAULT '',task_timeout_wrapup_prompt TEXT NOT NULL DEFAULT '');
    CREATE TABLE agent_prompts(id BIGSERIAL PRIMARY KEY,agent_id BIGINT,version INT,template_text TEXT,
    note TEXT,updated_by TEXT,UNIQUE(agent_id,version));`);
  for(const role of Object.keys(ROLE_PROMPTS))await db.query('INSERT INTO agents(key) VALUES($1)',[role]);
  const selected=async()=>(await db.query(`SELECT a.*,p.version,p.template_text,p.note FROM agents a
    LEFT JOIN agent_prompts p ON p.id=a.current_prompt_id ORDER BY a.key`)).rows;

  await t.test('concurrent first initialization creates one version per role with exact defaults',async()=>{
    await Promise.all([seedBuiltinPrompts(db),seedBuiltinPrompts(db)]);
    const rows=await selected();
    for(const row of rows){
      assert.equal(row.template_text,ROLE_PROMPTS[row.key as keyof typeof ROLE_PROMPTS]);
      assert.equal(row.version,1);assert.equal(row.note,null);
    }
    assert.equal((await db.query('SELECT count(*) n FROM agent_prompts')).rows[0]!.n,String(rows.length));
    const worker=rows.find(row=>row.key==='worker')!;
    assert.equal(worker.wrapup_prompt,WORKER_WRAPUP);
    assert.equal(worker.task_timeout_wrapup_prompt,WORKER_TASK_TIMEOUT_WRAPUP);
    // No migration marker table is needed to initialize prompts.
  });

  await t.test('restart preserves user edits, selected historical versions and wrapup configuration',async()=>{
    const worker=(await selected()).find(row=>row.key==='worker')!;
    await db.query('UPDATE agent_prompts SET template_text=$1,note=$2 WHERE id=$3',
      ['用户选择的完整提示词','用户备注',worker.current_prompt_id]);
    await db.query(`INSERT INTO agent_prompts(agent_id,version,template_text) VALUES($1,2,'未选中的版本')`,[worker.id]);
    await db.query(`UPDATE agents SET wrapup_prompt='自定义收尾',task_timeout_wrapup_prompt='' WHERE id=$1`,[worker.id]);
    const before=await selected();
    await seedBuiltinPrompts(db);
    assert.deepEqual(await selected(),before);
    assert.equal((await db.query('SELECT count(*) n FROM agent_prompts')).rows[0]!.n,String(Object.keys(ROLE_PROMPTS).length+1));
  });

  await t.test('existing history without a selected version is not rewritten or auto-selected',async()=>{
    await db.query("UPDATE agents SET current_prompt_id=NULL WHERE key='worker'");
    const before=await selected();await seedBuiltinPrompts(db);
    assert.deepEqual(await selected(),before);
  });
});
