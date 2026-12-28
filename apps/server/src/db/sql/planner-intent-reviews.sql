CREATE TABLE IF NOT EXISTS planner_intent_reviews (
 task_id BIGINT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
 last_intent_id BIGINT NOT NULL,
 rounds_without_intent SMALLINT NOT NULL,
 run_started_at TIMESTAMPTZ,
 proposal_id UUID
);
ALTER TABLE planner_intent_reviews ADD COLUMN IF NOT EXISTS run_started_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS planner_intent_review_history (
 id UUID PRIMARY KEY,
 task_id BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 last_intent_id BIGINT NOT NULL,
 run_started_at TIMESTAMPTZ,
 blocker TEXT NOT NULL,
 next_step TEXT NOT NULL,
 status TEXT NOT NULL CHECK (status IN ('pending','confirmed','dismissed','expired')),
 created_at TIMESTAMPTZ NOT NULL,
 decided_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS planner_intent_review_history_task
 ON planner_intent_review_history(task_id,created_at DESC,id);

DO $migration$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='planner_intent_reviews'::regclass AND attname='status' AND NOT attisdropped) THEN
  INSERT INTO planner_intent_review_history
    (id,task_id,last_intent_id,run_started_at,blocker,next_step,status,created_at,decided_at)
  SELECT r.proposal_id,r.task_id,r.last_intent_id,t.first_run_at,r.blocker,r.next_step,r.status,r.created_at,r.decided_at
  FROM planner_intent_reviews r JOIN tasks t ON t.id=r.task_id
  WHERE r.proposal_id IS NOT NULL AND r.status IS NOT NULL
  ON CONFLICT (id) DO NOTHING;
  UPDATE planner_intent_reviews r SET run_started_at=t.first_run_at FROM tasks t WHERE t.id=r.task_id;
  ALTER TABLE planner_intent_reviews DROP COLUMN status, DROP COLUMN blocker,
    DROP COLUMN next_step, DROP COLUMN created_at, DROP COLUMN decided_at;
 END IF;
END
$migration$;
