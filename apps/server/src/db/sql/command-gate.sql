CREATE TABLE IF NOT EXISTS command_gate_config (
 singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK(singleton),
 revision INTEGER NOT NULL DEFAULT 1,
 config JSONB NOT NULL DEFAULT '{"enabled":true,"disabledBuiltins":[],"rules":[]}'::jsonb,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO command_gate_config(singleton) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS command_gate_events (
 id BIGSERIAL PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 task_id BIGINT, conversation_id BIGINT, intent_id BIGINT, role TEXT NOT NULL,
 tool_name TEXT NOT NULL, tool_call_id TEXT NOT NULL, rule_id TEXT NOT NULL,
 rule_name TEXT NOT NULL, reason TEXT NOT NULL, scope TEXT NOT NULL,
 revision INTEGER NOT NULL, input_sha256 TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS command_gate_events_recent ON command_gate_events(created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS command_gate_events_task ON command_gate_events(task_id,id DESC);

ALTER TABLE command_gate_events ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'rule';
ALTER TABLE command_gate_events ADD COLUMN IF NOT EXISTS decision TEXT NOT NULL DEFAULT 'deny';
ALTER TABLE command_gate_events ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'denied';
ALTER TABLE command_gate_events ADD COLUMN IF NOT EXISTS runtime_id TEXT;
ALTER TABLE command_gate_events ADD COLUMN IF NOT EXISTS input JSONB;
ALTER TABLE command_gate_events ADD COLUMN IF NOT EXISTS review JSONB;
ALTER TABLE command_gate_events ADD COLUMN IF NOT EXISTS profile_id BIGINT;
ALTER TABLE command_gate_events ADD COLUMN IF NOT EXISTS model TEXT;
ALTER TABLE command_gate_events ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE command_gate_events ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ;
ALTER TABLE command_gate_events ADD COLUMN IF NOT EXISTS execution_status TEXT NOT NULL DEFAULT 'not_executed';
ALTER TABLE command_gate_events ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS command_gate_pending ON command_gate_events(status,expires_at) WHERE status='pending';
CREATE INDEX IF NOT EXISTS command_gate_call ON command_gate_events(runtime_id,tool_call_id);

-- Existing tasks retain NULL (global policy); only newly inserted tasks default to block.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS command_gate_mode TEXT CHECK(command_gate_mode IN ('block','off','ask'));
ALTER TABLE tasks ALTER COLUMN command_gate_mode SET DEFAULT 'block';
ALTER TABLE command_gate_events ADD COLUMN IF NOT EXISTS task_mode TEXT;
