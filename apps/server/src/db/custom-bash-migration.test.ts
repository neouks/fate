import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {migrateCustomBashTools} from './custom-bash-migration.js';
import {Database} from './index.js';

test('the custom tool timeout upgrade changes the old default once', {
  skip: process.env.FATE_TEST_POSTGRES !== '1', timeout: 10_000,
}, async t => {
  const schema = 'custom_tool_timeout_' + randomUUID().replaceAll('-', '');
  const connectionString = postgresDSN().dsn;
  const admin = new pg.Client({connectionString});
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new Database(new pg.Pool({connectionString, options: `-c search_path=${schema}`}));
  t.after(async () => {
    await db.close();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await db.query(`CREATE TABLE settings(key text PRIMARY KEY, value text NOT NULL);
    CREATE TABLE tools(key text PRIMARY KEY, kind text, system boolean, exec jsonb);
    INSERT INTO tools VALUES
      ('bash', 'bash', false, '{"timeout_ms":30000,"tool_path":"/fixture"}'),
      ('http', 'http', false, '{"timeout_ms":"30000"}'),
      ('script', 'script', false, '{"timeout_ms":45000}'),
      ('builtin', 'builtin', true, '{"timeout_ms":30000}');`);

  await migrateCustomBashTools(db);
  const toolSettings = async () => Object.fromEntries((await db.query('SELECT key,exec FROM tools')).rows.map(row => [row.key, row.exec]));
  assert.deepEqual(await toolSettings(), {
    bash: {timeout_ms: 1_800_000, tool_path: '/fixture'},
    http: {timeout_ms: 1_800_000},
    script: {timeout_ms: 45_000},
    builtin: {timeout_ms: 30_000},
  });
  await db.query(`UPDATE tools SET exec='{"timeout_ms":30000}' WHERE key='http'`);
  await migrateCustomBashTools(db);
  assert.deepEqual((await toolSettings()).http, {timeout_ms: 30_000});
});
