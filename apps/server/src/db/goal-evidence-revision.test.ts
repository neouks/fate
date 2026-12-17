import {strict as assert} from 'node:assert';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {goalEvidenceRevisionSQL,goalIntegritySQL} from './goal-integrity-migration.js';

test('goal verification follows material revisions while report reads stay versioned',
  {skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:30000},async t=>{
  const db=new pg.Client({connectionString:postgresDSN().dsn});
  await db.connect();
  t.after(async()=>{try{await db.query('ROLLBACK');}finally{await db.end();}});
  const schema='proof_'+randomUUID().replaceAll('-','');
  await db.query('BEGIN;CREATE SCHEMA '+schema+';SET LOCAL search_path='+schema);
  for(const file of ['schema','finding-reproduction','planner-context-deltas','graph-projection'])
    await db.query(readFileSync(new URL('./sql/'+file+'.sql',import.meta.url),'utf8'));
  await db.query(goalIntegritySQL);
  const status=async()=> (await db.query(`SELECT task_display_status(1) displayed,
    goal_acceptance_valid(1) direct,goal_acceptance_valid(2) coverage,
    task_goals_satisfied(1) satisfied,manual_completed FROM tasks WHERE id=1`)).rows[0];
  const done={displayed:'done',direct:true,coverage:true,satisfied:true,manual_completed:false};
  const oldHash=`CREATE OR REPLACE FUNCTION goal_evidence_hash(p_id BIGINT) RETURNS TEXT LANGUAGE sql STABLE AS $$
    SELECT md5(jsonb_build_array(n.payload,n.state,n.content_version,f.evidence,f.status,f.evidence_version)::text)
    FROM exploration_nodes n LEFT JOIN findings f ON f.node_id=n.id WHERE n.id=p_id
  $$;`;
  await db.query(oldHash);
  await db.query(`
    DELETE FROM graph_projection_migrations WHERE version=2;
    INSERT INTO explorations(id,goal) VALUES(1,'fixture');
    INSERT INTO tasks(id,exploration_id,goal,description) VALUES(1,1,'fixture','');
    INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload) VALUES
      (1,1,'goal','met','{"text":"fixture"}'),(2,1,'goal','met','{"text":"资产测试覆盖率达到100%"}'),
      (3,1,'finding','confirmed','{"scope":{"tested":"fixture"},"writeback":{"coverage_eligible":true}}'),
      (4,1,'finding','confirmed','{}'),(5,1,'goal','met','{"text":"another"}');
    INSERT INTO findings(id,task_id,node_id,evidence,evidence_version)
      VALUES(10,1,3,'original',1),(11,1,4,'second',1);
    INSERT INTO assets(id,type,domain) VALUES(1,'root_domain','fixture.invalid');
    INSERT INTO task_asset_links(task_id,asset_id) VALUES(1,1);
    INSERT INTO exploration_anchors(node_id,asset_id) VALUES(3,1),(4,1);
    UPDATE findings SET report='prior report' WHERE id=11;
    INSERT INTO goal_acceptance(id,task_id,goal_id,goal_hash,goal_text,evidence_id,evidence_hash,method,status,coverage)
    SELECT id,1,id,goal_text_hash(id),'fixture',evidence,goal_evidence_hash(evidence),method,'approved',
      CASE WHEN method='coverage' THEN goal_coverage_snapshot(1) END
    FROM (VALUES(1,3,'evidence'),(2,3,'coverage'),(5,4,'evidence')) x(id,evidence,method);
    UPDATE tasks SET status='done',completed_at=now() WHERE id=1;
  `);
  assert.deepEqual(await status(),done);
  // The fixture is inside one rollback-only transaction. Set the event
  // times explicitly so both sides of the approval boundary are covered.
  await db.query("UPDATE findings SET report='first report',report_revision=1 WHERE id=10");
  await db.query("UPDATE exploration_context_events SET created_at=now()+interval '1 second' WHERE node_id=3 AND subject_version=1");
  assert.equal((await status()).displayed,'needs_attention');
  await db.query(goalEvidenceRevisionSQL);
  assert.deepEqual(await status(),done);
  const snapshot=async()=> (await db.query(`SELECT goal_evidence_hash(3) digest,goal_coverage_snapshot(1) coverage,
    (SELECT jsonb_agg(evidence_hash ORDER BY id) FROM goal_acceptance) approvals`)).rows[0];
  const accepted=await snapshot();
  await db.query(goalEvidenceRevisionSQL);
  assert.deepEqual(await snapshot(),accepted);
  await db.query("UPDATE findings SET report=report||' edit',report_revision=report_revision+1");
  assert.deepEqual(await status(),done);
  assert.deepEqual(await snapshot(),accepted);
  assert.deepEqual((await db.query('SELECT content_version,report_revision FROM exploration_nodes WHERE id=3')).rows[0],
    {content_version:2,report_revision:2});

  async function changed(sql:string){
    await db.query('SAVEPOINT before_change');
    await db.query(sql);
    const result=await status();
    assert.equal(result.satisfied,false);
    assert.equal(result.displayed,'needs_attention');
    await db.query('ROLLBACK TO before_change');
    return result;
  }
  await t.test('new evidence while saving a report still invalidates acceptance',async()=>{
    const state=await changed("UPDATE findings SET report='new',evidence_version=evidence_version+1 WHERE id=10");
    assert.equal(state.direct,false);assert.equal(state.coverage,false);
  });
  await t.test('material changes stay invalid even if the text later reverts',async()=>{
    for(const sql of [
      "UPDATE findings SET evidence='amended' WHERE id=10",
      "UPDATE findings SET report='new',status='false_positive' WHERE id=10",
      "UPDATE exploration_nodes SET payload=payload||'{\"summary\":\"edit\"}' WHERE id=3",
      "UPDATE findings SET summary='edit' WHERE id=10; UPDATE findings SET summary='' WHERE id=10",
    ])assert.equal((await changed(sql)).direct,false);
  });
  await t.test('coverage still tracks other evidence and the asset scope',async()=>{
    for(const sql of ["UPDATE findings SET evidence_version=2 WHERE id=11","DELETE FROM task_asset_links WHERE task_id=1"]){
      const state=await changed(sql);
      assert.equal(state.direct,true);assert.equal(state.coverage,false);
    }
  });
  await t.test('upgrade cannot approve a changed or revoked proof',async()=>{
    await db.query(oldHash);
    await db.query(`DELETE FROM graph_projection_migrations WHERE version=2;
      UPDATE goal_acceptance SET evidence_hash=goal_evidence_hash(evidence_id);
      UPDATE goal_acceptance SET status='invalidated' WHERE id=5;
      UPDATE findings SET evidence_version=evidence_version+1 WHERE id=10`);
    await db.query(goalEvidenceRevisionSQL);
    assert.equal((await status()).direct,false);
    assert.equal((await db.query("SELECT status FROM goal_acceptance WHERE id=5")).rows[0].status,'invalidated');
  });
});
