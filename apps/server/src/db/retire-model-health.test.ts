import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';

// A private transactional schema keeps the live database and settings untouched.
test('model availability retirement upgrades old and fresh schemas idempotently',{
 skip:process.env.TEST_MODEL_RETIREMENT!=='1'&&'PostgreSQL integration test requires TEST_MODEL_RETIREMENT=1',
},async()=>{
 const client=new pg.Client({connectionString:postgresDSN().dsn});await client.connect();
 const schema=readFileSync(new URL('./sql/schema.sql',import.meta.url),'utf8');
 const migration=schema.slice(schema.indexOf('-- Retire obsolete model availability state'),schema.indexOf('-- D. 任务层'));
 try{
  await client.query('BEGIN');
  await client.query(`CREATE SCHEMA test_model_retirement_${process.pid}`);
  await client.query(`SET LOCAL search_path TO test_model_retirement_${process.pid}`);
  await client.query('CREATE TABLE settings(key text PRIMARY KEY,value text NOT NULL,updated_at timestamptz DEFAULT now())');
  await client.query('CREATE TABLE llm_profile_health(profile_id bigint PRIMARY KEY,open_until timestamptz)');
  await client.query("INSERT INTO llm_profile_health VALUES(1,now()+interval '1 hour')");
  const connect={attempts:2,interval_ms:500},empty={attempts:1,interval_ms:0};
  await client.query('INSERT INTO settings(key,value) VALUES($1,$2)',['llm_retry_policy',JSON.stringify({connect,empty,breaker:{attempts:3,interval_ms:60000}})]);
  await client.query("INSERT INTO settings(key,value) VALUES('other','untouched')");
  for(let i=0;i<2;i++){
   await client.query(migration);
   assert.equal((await client.query("SELECT to_regclass('llm_profile_health') retired")).rows[0].retired,null);
   assert.deepEqual(JSON.parse((await client.query("SELECT value FROM settings WHERE key='llm_retry_policy'")).rows[0].value),{connect,empty});
   assert.equal((await client.query("SELECT value FROM settings WHERE key='other'")).rows[0].value,'untouched');
  }
  // Invalid and non-object legacy settings must not break application startup.
  for(const value of ['not json','null','[]']){
   await client.query("UPDATE settings SET value=$1 WHERE key='llm_retry_policy'",[value]);
   await client.query(migration);
   assert.equal((await client.query("SELECT value FROM settings WHERE key='llm_retry_policy'")).rows[0].value,value);
  }
  await client.query("DELETE FROM settings WHERE key='llm_retry_policy'");
  await client.query(migration);
  assert.equal((await client.query("SELECT count(*) FROM settings WHERE key='llm_retry_policy'")).rows[0].count,'0');
 }finally{await client.query('ROLLBACK');await client.end();}
});
