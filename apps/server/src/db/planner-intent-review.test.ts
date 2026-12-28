import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { postgresDSN } from "../config/index.js";
import { ExplorationStore } from "./exploration.js";
import { Database } from "./index.js";
import { acknowledgePlannerContext } from "./planner-context.js";
import {
  decidePlannerIntentReview, latestTaskIntentID, listPlannerIntentReviewDecisions,
  pendingPlannerIntentReview, savePlannerIntentReview,
} from "./planner-intent-review.js";

const schemaSQL = readFileSync(new URL("./sql/planner-intent-reviews.sql", import.meta.url), "utf8");

test("Planner review lifecycle, legacy migration and isolated write failure", {
  skip: process.env.FATE_TEST_POSTGRES !== "1",
  timeout: 20000,
}, async (t) => {
  const dsn = postgresDSN().dsn;
  const schema = "planner_review_" + randomUUID().replaceAll("-", "");
  const admin = new pg.Client({ connectionString: dsn });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new Database(new pg.Pool({ connectionString: dsn, options: `-c search_path=${schema}` }));
  t.after(async () => {
    await db.close();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); }
    finally { await admin.end(); }
  });

  await db.query(`
    CREATE TABLE tasks(id bigint PRIMARY KEY,exploration_id bigint,status text DEFAULT 'running',
      paused boolean DEFAULT false,queued boolean DEFAULT false,deleted_at timestamptz,archived_at timestamptz,
      first_run_at timestamptz DEFAULT clock_timestamp(),deadline_at timestamptz,execution_mode text DEFAULT 'managed',
      auto_scenario text,auto_finish_requested_at timestamptz,goal_operator text DEFAULT 'AND',satisfied boolean DEFAULT false);
    CREATE TABLE exploration_nodes(id bigint PRIMARY KEY,exploration_id bigint,kind text,state text,payload jsonb DEFAULT '{}');
    CREATE TABLE exploration_context_events(id bigint PRIMARY KEY,exploration_id bigint,acknowledged_at timestamptz);
    CREATE FUNCTION task_goals_satisfied(exp bigint) RETURNS boolean LANGUAGE sql STABLE AS
      $$ SELECT satisfied FROM tasks WHERE exploration_id=exp $$;
    CREATE FUNCTION goal_display_state(goal_id bigint) RETURNS text LANGUAGE sql STABLE AS
      $$ SELECT CASE WHEN state='met' THEN 'met' ELSE 'open' END FROM exploration_nodes WHERE id=goal_id $$;
    INSERT INTO tasks(id,exploration_id) VALUES (1,10),(2,20),(3,30);
    INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload) VALUES
      (4,10,'goal','open','{"text":"验收已有证据"}'),(9,10,'intent','done','{}'),(10,10,'intent','blocked','{}');
    CREATE TABLE planner_intent_reviews(task_id bigint PRIMARY KEY REFERENCES tasks(id),
      last_intent_id bigint NOT NULL,rounds_without_intent smallint NOT NULL,proposal_id uuid,
      blocker text,next_step text,status text,created_at timestamptz,decided_at timestamptz);
    INSERT INTO planner_intent_reviews(task_id,last_intent_id,rounds_without_intent,proposal_id,blocker,next_step,status,created_at,decided_at)
    VALUES (3,0,3,'72984e40-cc61-48d6-9878-99220ecb1224','旧记录','旧建议','confirmed',now(),now());
  `);
  await db.query(schemaSQL);
  await db.query(schemaSQL);
  const legacy = await listPlannerIntentReviewDecisions(db, 3);
  assert.deepEqual(legacy.map(row => [row.id, row.status]), [["72984e40-cc61-48d6-9878-99220ecb1224", "confirmed"]]);

  t.mock.method(ExplorationStore.prototype, "executionCounts", async () => (
    { goals: 3, met: 1, goalsSatisfied: false }
  ));
  const round = (before = "10") => savePlannerIntentReview(db, 1, 10, before, async () => {});
  assert.equal(await latestTaskIntentID(db, 10), "10");
  assert.equal(await round(), "unchanged");
  assert.equal(await round(), "unchanged");
  assert.equal(await pendingPlannerIntentReview(db, 1), null);
  assert.equal(await round(), "created");
  const first = await pendingPlannerIntentReview(db, 1);
  assert.ok(first);
  assert.match(first.blocker, /1\/3.*验收已有证据.*#10（受阻）/);
  assert.match(first.next_step, /验收依据/);
  assert.equal(await round(), "unchanged");
  assert.equal((await pendingPlannerIntentReview(db, 1))?.id, first.id);

  await db.query("UPDATE tasks SET status='done' WHERE id=1");
  assert.equal(await pendingPlannerIntentReview(db, 1), null);
  assert.equal(await decidePlannerIntentReview(db, 1, first.id, "confirmed"), false);
  await db.query("UPDATE tasks SET status='running',first_run_at=clock_timestamp() WHERE id=1");
  assert.equal(await pendingPlannerIntentReview(db, 1), null);
  assert.equal(await decidePlannerIntentReview(db, 1, first.id, "dismissed"), false);

  await db.query("INSERT INTO exploration_nodes(id,exploration_id,kind,state) VALUES (11,10,'intent','running')");
  assert.equal(await round(), "unchanged");
  assert.equal(await round("11"), "unchanged");
  assert.equal(await round("11"), "unchanged");
  assert.equal(await round("11"), "created");
  const second = await pendingPlannerIntentReview(db, 1);
  assert.ok(second && second.id !== first.id);
  assert.match(second.next_step, /#11.*会话进度/);
  assert.equal(await decidePlannerIntentReview(db, 2, second.id, "confirmed"), false);
  assert.equal(await decidePlannerIntentReview(db, 1, second.id, "confirmed"), true);
  assert.equal(await decidePlannerIntentReview(db, 1, second.id, "confirmed"), true);
  assert.equal(await decidePlannerIntentReview(db, 1, second.id, "dismissed"), false);
  assert.equal(await pendingPlannerIntentReview(db, 1), null);

  const newIntent = async (id: number) => {
    await db.query("INSERT INTO exploration_nodes(id,exploration_id,kind,state) VALUES ($1,10,'intent','done')", [id]);
    for (const expected of ["unchanged", "unchanged", "created"]) assert.equal(await round(String(id)), expected);
    const review = await pendingPlannerIntentReview(db, 1);
    assert.ok(review);
    return review;
  };
  const third = await newIntent(12);
  assert.equal(await decidePlannerIntentReview(db, 1, third.id, "dismissed"), true);
  const fourth = await newIntent(13);
  await db.query("INSERT INTO exploration_nodes(id,exploration_id,kind,state) VALUES (14,10,'intent','done')");
  assert.equal(await pendingPlannerIntentReview(db, 1), null);
  assert.equal(await decidePlannerIntentReview(db, 1, fourth.id, "confirmed"), false);
  const history = await listPlannerIntentReviewDecisions(db, 1);
  assert.deepEqual(history.map(row => [row.id, row.status]), [[third.id, "dismissed"], [second.id, "confirmed"]]);
  assert.deepEqual((await db.query("SELECT id FROM exploration_nodes WHERE kind='intent' AND state IN ('open','running')")).rows, [{ id: "11" }]);

  await db.query(`
    INSERT INTO exploration_context_events(id,exploration_id) VALUES (7,10);
    CREATE FUNCTION fail_review_write() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'injected review write failure'; END $$;
    CREATE TRIGGER force_review_failure BEFORE INSERT OR UPDATE ON planner_intent_reviews
      FOR EACH ROW EXECUTE FUNCTION fail_review_write();
  `);
  await db.transaction(tx => acknowledgePlannerContext(tx, 10, "completed-round", [7]));
  assert.equal(await round("14"), "unavailable");
  assert.equal((await db.query("SELECT acknowledged_at IS NOT NULL AS acked FROM exploration_context_events WHERE id=7")).rows[0]?.acked, true);
  assert.deepEqual((await listPlannerIntentReviewDecisions(db, 1)).map(row => row.id), [third.id, second.id]);
});
