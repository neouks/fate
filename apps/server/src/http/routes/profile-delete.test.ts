import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import {postgresDSN} from '../../config/index.js';
import {Database} from '../../db/index.js';
import {windowSetting} from '../../pi/context-window.js';
import {registerConfigRoutes} from './config.js';

test('deleting a profile detaches requests without replaying metering', {
  skip: process.env.FATE_TEST_POSTGRES !== '1', timeout: 30000,
}, async t => {
  const schema = 'profile_delete_' + randomUUID().replaceAll('-', '');
  const pool = new pg.Pool({
    connectionString: postgresDSN().dsn,
    options: '-c search_path=' + schema + ' -c lock_timeout=300ms',
  });
  const db = new Database(pool);
  const app = Fastify();
  app.decorate('db', db);
  registerConfigRoutes(app);
  t.after(async () => {
    await app.close();
    try { await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await pool.end(); }
  });
  await db.query('CREATE SCHEMA ' + schema);
  for (const name of ['schema', 'usage-ledger']) {
    await db.query(readFileSync(new URL('../../db/sql/' + name + '.sql', import.meta.url), 'utf8'));
  }
  const remove = (id: number) => app.inject({method:'DELETE', url:'/api/llm/profiles/' + id});
  await db.query(`
    INSERT INTO llm_profiles(id,name,format,model,is_default) VALUES
      (1,'current','openai','fixture',true),(2,'previous','openai','fixture',false);
    INSERT INTO explorations(id,goal) VALUES(1,'fixture');
    INSERT INTO tasks(id,exploration_id,description,goal,llm_profile_id,active_llm_profile_id)
      VALUES(1,1,'fixture','fixture',2,2);
    INSERT INTO task_llm_profiles(task_id,profile_id,position) VALUES(1,2,0);
    INSERT INTO llm_request_attempts(id,task_id,role,model,status,profile_id)
      SELECT n,1,'mainagent','fixture','running',2 FROM generate_series(1,100) n;
    INSERT INTO llm_recordings(audit_id,request_body,response_body) VALUES(1,'fixture','response');
  `);
  await db.platform().setSetting(windowSetting(2), 'fixture');
  const version = async () => (await db.query(
    "SELECT version FROM stream_usage_versions WHERE scope='task' AND scope_id=1"
  )).rows[0]!.version;
  const before = await version();
  assert.equal((await remove(1)).statusCode, 409);
  const result = await remove(2);
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(await version(), before, 'deleting a profile must not invalidate usage for every request');
  assert.equal(await db.platform().getSetting(windowSetting(2)), null);
  const counts = await db.query(`SELECT
    (SELECT count(*)::int FROM llm_request_attempts WHERE profile_id IS NULL) detached,
    (SELECT count(*)::int FROM llm_usage_ledger WHERE profile_id=2 AND profile_name='previous') retained,
    (SELECT count(*)::int FROM task_llm_profiles) bindings,
    (SELECT response_body FROM llm_recordings WHERE audit_id=1) recording`);
  assert.deepEqual(counts.rows[0], {detached:100, retained:100, bindings:0, recording:'response'});
  assert.equal((await remove(2)).statusCode, 404);
  await db.query(`UPDATE llm_request_attempts SET status='completed',usage='{"input":42}',finished_at=now() WHERE id=1`);
  const receipt = (await db.query('SELECT status,usage,profile_name FROM llm_usage_ledger WHERE audit_id=1')).rows[0];
  assert.deepEqual(receipt,{status:'completed',usage:{input:42},profile_name:'previous'});
  assert.notEqual(await version(), before);

  // A second connection holds the profile lock while the API tries to delete it.
  await db.query("INSERT INTO llm_profiles(id,name,format,model) VALUES(3,'busy','openai','fixture')");
  await db.transaction(async tx => {
    await tx.query('SELECT id FROM llm_profiles WHERE id=3 FOR UPDATE');
    const conflict = await remove(3);
    assert.equal(conflict.statusCode, 409, conflict.body);
    assert.match(conflict.json().error, /稍后/);
  });
  assert.equal((await remove(3)).statusCode, 200);
});
