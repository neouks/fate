import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {Database} from './index.js';
import {backfillUsageLedger} from './usage-ledger.js';

test('usage backfill retries atomically and leaves subsequent receipts to triggers', {
  skip: process.env.FATE_TEST_POSTGRES !== '1', timeout: 30000,
}, async t => {
  const schema = 'ledger_' + randomUUID().replaceAll('-', '');
  const pool = new pg.Pool({connectionString: postgresDSN().dsn, options: '-c search_path=' + schema});
  const db = new Database(pool);
  t.after(async () => {
    try { await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await pool.end(); }
  });
  await db.query('CREATE SCHEMA ' + schema);
  await db.query(readFileSync(new URL('./sql/schema.sql', import.meta.url), 'utf8'));
  const request = "INSERT INTO llm_request_attempts(role,model,status) VALUES ('mainagent','fixture','completed')";
  const result = "INSERT INTO activity(exploration_id,worker,kind,input_tokens) VALUES(1,'main','result',10)";
  await db.query(`
    INSERT INTO explorations(id,goal) VALUES(1,'fixture');
    INSERT INTO tasks(id,exploration_id,description,goal) VALUES(1,1,'fixture','fixture');
    ${request};
    ${result};
  `);
  await db.query(readFileSync(new URL('./sql/usage-ledger.sql', import.meta.url), 'utf8'));
  const counts = async () => (await db.query(`SELECT
    (SELECT count(*)::int FROM usage_ledger_migrations) AS markers,
    (SELECT count(*)::int FROM llm_usage_ledger) AS receipts`)).rows[0];

  // Make the last import fail after the earlier statements have already run.
  await db.query('ALTER TABLE conversation_activities RENAME TO unavailable');
  await assert.rejects(backfillUsageLedger(db), {code: '42P01'});
  assert.deepEqual(await counts(), {markers: 0, receipts: 0});
  await db.query('ALTER TABLE unavailable RENAME TO conversation_activities');
  await Promise.all([backfillUsageLedger(db), backfillUsageLedger(db)]);
  assert.deepEqual(await counts(), {markers: 1, receipts: 2});

  // A warm startup must not even read the old source tables.
  await db.query('ALTER TABLE conversation_activities RENAME TO unavailable');
  await backfillUsageLedger(db);
  await db.query('ALTER TABLE unavailable RENAME TO conversation_activities');
  await db.query(request);
  await db.query(result);
  assert.deepEqual(await counts(), {markers: 1, receipts: 4});
});
