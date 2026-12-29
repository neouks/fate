-- Stable identity for display and recovery, separate from cold-graph age.
CREATE TABLE IF NOT EXISTS planner_display_rounds (
  exploration_id BIGINT NOT NULL REFERENCES explorations(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  number BIGINT NOT NULL CHECK (number > 0),
  title TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  PRIMARY KEY (exploration_id, turn_id),
  UNIQUE (exploration_id, number)
);

ALTER TABLE planner_display_rounds ADD COLUMN IF NOT EXISTS dispatch_run_started_at TIMESTAMPTZ;
ALTER TABLE planner_display_rounds ADD COLUMN IF NOT EXISTS dispatch_intent_before BIGINT;
ALTER TABLE planner_display_rounds ADD COLUMN IF NOT EXISTS dispatch_settled_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS planner_unsettled_dispatch_round ON planner_display_rounds(exploration_id)
  WHERE dispatch_run_started_at IS NOT NULL AND dispatch_settled_at IS NULL;

CREATE TABLE IF NOT EXISTS planner_dispatch_progress (
  exploration_id BIGINT PRIMARY KEY REFERENCES explorations(id) ON DELETE CASCADE,
  run_started_at TIMESTAMPTZ NOT NULL,
  last_round_id TEXT NOT NULL,
  last_intent_id BIGINT NOT NULL,
  rounds_without_intent INTEGER NOT NULL
);
