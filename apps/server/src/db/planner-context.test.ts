import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import pg from 'pg';
import { postgresDSN } from '../config/index.js';
import { contextGetTool } from '../tools/context-read.js';
import { addIntentTool } from '../tools/intents.js';
import { runContext } from '../tools/context.js';
import { goalIntegritySQL } from './goal-integrity-migration.js';
import { Database } from './index.js';
import { acknowledgePlannerContext, hasPendingPlannerChanges, pendingPlannerContext } from './planner-context.js';
import { readPlannerReport } from '../http/routes/planner-report.js';

test('Planner notifications only publish field references backed by stored content', {
  skip: process.env.FATE_TEST_POSTGRES !== '1',
  timeout: 30_000,
}, async t => {
  const pool = new pg.Pool({ connectionString: postgresDSN().dsn });
  const client = await pool.connect();
  t.after(async () => {
    try { await client.query('ROLLBACK'); }
    finally { client.release(); await pool.end(); }
  });
  const db = new Database(pool, client);
  const schema = 'planner_refs_' + randomUUID().replaceAll('-', '');
  await db.query('BEGIN; CREATE SCHEMA ' + schema + '; SET LOCAL search_path=' + schema);
  for (const file of ['schema', 'finding-reproduction', 'planner-context-deltas', 'graph-projection']) {
    await db.query(readFileSync(new URL('./sql/' + file + '.sql', import.meta.url), 'utf8'));
  }
  await db.query(goalIntegritySQL);
  await db.query(`
    INSERT INTO explorations(id,goal) VALUES(1,'catalogue'),(2,'separate catalogue');
    INSERT INTO tasks(id,exploration_id,description,goal)
      VALUES(1,1,'catalogue','catalogue'),(2,2,'separate catalogue','separate catalogue');
    INSERT INTO exploration_nodes(id,exploration_id,kind,state,origin,payload) VALUES
      (1,1,'fact','confirmed','system','{"summary":"Catalogue initialized","goal":"Count items","description":"Fixture"}'),
      (2,1,'fact','confirmed','system','{"summary":"No supporting record","evidence":null,"scope":null}'),
      (3,1,'fact','confirmed','system',jsonb_build_object('evidence',E' \\t\\n','scope','{}'::jsonb)),
      (4,1,'fact','confirmed','system','{"evidence":{"note":"legacy value"},"scope":"legacy value"}'),
      (5,1,'fact','confirmed','system','{"summary":"Observed","evidence":"Catalogue has two entries","scope":{"tested":"catalogue"}}'),
      (6,1,'finding','confirmed','system','{"summary":"Missing record"}'),
      (7,1,'finding','confirmed','system','{"summary":"Blank record"}'),
      (8,1,'finding','confirmed','system','{"summary":"Reviewed record"}'),
      (9,1,'finding','confirmed','system','{"summary":"Ambiguous record"}');
    INSERT INTO findings(id,task_id,node_id,evidence) VALUES
      (1,2,6,'Different task'),
      (2,1,7,E' \\n'),
      (3,1,8,'Catalogue entry checked'),
      (4,1,9,'One of two records'),
      (5,1,9,'');
  `);

  const { changes, ids } = await pendingPlannerContext(db, 1, 1);
  const byRef = new Map(changes.map(change => [change.ref, change]));
  for (const id of [1, 2, 3, 4, 6, 7, 9]) {
    const entry = byRef.get('node:' + id);
    assert.ok(entry, 'missing node ' + id);
    assert.equal(Object.hasOwn(entry, 'evidence_read'), false, 'unexpected evidence pointer for node ' + id);
    assert.equal(Object.hasOwn(entry, 'scope_read'), false, 'unexpected scope pointer for node ' + id);
  }

  const fact = byRef.get('node:5')!;
  const finding = byRef.get('node:8')!;
  assert.deepEqual(fact.evidence_read, { ref: 'node:5', view: 'detail', field: '/payload/evidence', version: fact.version });
  assert.deepEqual(fact.scope_read, { ref: 'node:5', field: '/payload/scope', version: fact.version });
  assert.deepEqual(finding.evidence_read, { ref: 'node:8', view: 'detail', field: '/finding_detail/evidence', version: finding.version });
  assert.doesNotMatch(JSON.stringify(changes), /Catalogue has two entries|Catalogue entry checked|Different task/);

  const tool = contextGetTool(runContext(db, 1, 1, 'planner'));
  const params = tool.prepareArguments!({ items: [fact.evidence_read, fact.scope_read, finding.evidence_read] });
  const result = await tool.execute('catalogue-fixture', params, undefined, undefined, {} as never);
  assert.ok(!result.isError, JSON.stringify(result.content));
  const block = result.content[0];
  assert.equal(block?.type, 'text');
  assert.deepEqual(JSON.parse(block.text).items.map((item: { content: string }) => item.content), [
    'Catalogue has two entries', '{"tested":"catalogue"}', 'Catalogue entry checked',
  ]);

  assert.equal(await hasPendingPlannerChanges(db, 1), true);
  await acknowledgePlannerContext(db, 1, 'catalogue-fixture', ids);
  assert.equal(await hasPendingPlannerChanges(db, 1), false);
  await db.query(`INSERT INTO exploration_context_events(exploration_id,kind,subject_type,subject_id)
    VALUES(1,'cold_summaries','index',1)`);
  assert.equal(await hasPendingPlannerChanges(db, 1), false);
  assert.equal((await pendingPlannerContext(db, 1, 1)).ids.length, 1);

  await db.query(`UPDATE exploration_nodes SET payload=payload||'{"summary":"New catalogue entries"}' WHERE id=5`);
  assert.equal(await hasPendingPlannerChanges(db, 1), true);

  for (const file of ['planner-rounds', 'planner-history']) {
    const sql=readFileSync(new URL('./sql/' + file + '.sql', import.meta.url), 'utf8');
    await db.query(sql.replace(/^CREATE EXTENSION IF NOT EXISTS pg_trgm;\n/m, '').replace(/^CREATE INDEX IF NOT EXISTS planner_history_literal .*;\n/m, ''));
  }
  await db.query(`
    INSERT INTO exploration_nodes(id,exploration_id,kind,state,origin,payload) VALUES
      (10,1,'intent','done','planner','{"summary":"Catalogued historical records","planner_fallback_round":"legacy"}'),
      (11,2,'intent','done','planner','{"summary":"Separate catalogue","planner_fallback_round":"legacy"}');
    INSERT INTO activity(exploration_id,worker,kind,metadata) VALUES
      (1,'planner','round','{"turn_id":"legacy","event_type":"planner_round_start"}'),
      (1,'planner','result','{"turn_id":"legacy","event_type":"lifecycle","status":"completed"}');`);
  const { dispatch } = (await readPlannerReport(db, 1, 'legacy', {dispatch:0,steering:0}))!;
  assert.equal(dispatch.created_total, 1);
  assert.deepEqual(dispatch.items.map(item => [item.intent_id,item.status]), [[10,'automatic']]);

  const planner=addIntentTool(runContext(db,1,1,'planner'));
  for(const summary of [
    '核对意图 #10 之后新增的结果能否推进尚未验收的目标 #1，整理剩余缺口和下一步',
    '核对目标 #1 与最近的已保存结果，整理验收缺口和可执行的下一步',
  ]){
    const rejected=await planner.execute('catalogue-template',{intents:[{summary}]});
    assert.equal(rejected.isError,true);
    assert.match(JSON.stringify(rejected.content),/PLANNER_REVIEW_TEMPLATE/);
  }
  assert.equal(await db.exploration(1).hasOpenIntent(),false);
});
