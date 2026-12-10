-- Metering survives log cleanup and tool renames. Tool registration, never a
-- reusable display name, owns each count. Results may arrive before starts.
CREATE TABLE IF NOT EXISTS custom_tool_usage (
 registration_id TEXT NOT NULL,call_identity JSONB NOT NULL,identity_hash TEXT NOT NULL,
 tool_name TEXT NOT NULL,source TEXT NOT NULL,started_at TIMESTAMPTZ NOT NULL,
 outcome TEXT NOT NULL DEFAULT 'unknown' CHECK(outcome IN ('unknown','succeeded','failed')),
 PRIMARY KEY(registration_id,identity_hash)
);
CREATE TABLE IF NOT EXISTS custom_tool_usage_results (
 identity_hash TEXT PRIMARY KEY,call_identity JSONB NOT NULL,is_error BOOLEAN NOT NULL
);
CREATE TABLE IF NOT EXISTS custom_tool_usage_backfill (
 singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK(singleton),completed BOOLEAN NOT NULL DEFAULT false
);
INSERT INTO custom_tool_usage_backfill(singleton) VALUES(true) ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION record_custom_tool_start(
 registration TEXT,tool_name TEXT,identity JSONB,source TEXT,ts TIMESTAMPTZ
) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE h TEXT:=md5(identity::text);previous JSONB;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('custom-tool-usage:'||h,0));
 SELECT call_identity INTO previous FROM custom_tool_usage WHERE registration_id=registration AND identity_hash=h;
 IF FOUND AND previous<>identity THEN RAISE EXCEPTION 'Custom tool call identity collision';END IF;
 INSERT INTO custom_tool_usage(registration_id,tool_name,call_identity,identity_hash,source,started_at,outcome)
 VALUES(registration,tool_name,identity,h,source,ts,COALESCE((SELECT CASE WHEN is_error THEN 'failed' ELSE 'succeeded' END
 FROM custom_tool_usage_results WHERE identity_hash=h AND call_identity=identity),'unknown'))
 ON CONFLICT(registration_id,identity_hash) DO NOTHING;
END $$;

CREATE OR REPLACE FUNCTION record_custom_tool_result(identity JSONB,failed BOOLEAN) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE h TEXT:=md5(identity::text);previous JSONB;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('custom-tool-usage:'||h,0));
 SELECT call_identity INTO previous FROM custom_tool_usage_results WHERE identity_hash=h;
 IF FOUND AND previous<>identity THEN RAISE EXCEPTION 'Custom tool result identity collision';END IF;
 INSERT INTO custom_tool_usage_results(identity_hash,call_identity,is_error) VALUES(h,identity,COALESCE(failed,false))
 ON CONFLICT(identity_hash) DO UPDATE SET is_error=custom_tool_usage_results.is_error OR EXCLUDED.is_error;
 UPDATE custom_tool_usage SET outcome=CASE WHEN r.is_error THEN 'failed' ELSE 'succeeded' END
 FROM custom_tool_usage_results r WHERE custom_tool_usage.identity_hash=h AND custom_tool_usage.call_identity=identity AND r.identity_hash=h;
END $$;

CREATE OR REPLACE FUNCTION capture_custom_tool_usage() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE sc TEXT;identity JSONB;item JSONB;registration TEXT;
BEGIN
 IF NEW.kind NOT IN ('tool_use','tool_result') OR NEW.tool IS NULL THEN RETURN NULL;END IF;
 sc:=CASE WHEN TG_TABLE_NAME='activity' THEN 'task' ELSE 'conversation' END;
 IF sc='task' THEN
  identity:=tool_call_rollup_identity(sc,NEW.exploration_id,NEW.worker,NEW.node_id,NEW.main_seg,NEW.metadata->>'turn_id',NEW.tool_use_id,NEW.metadata,NEW.id);
 ELSE
  identity:=tool_call_rollup_identity(sc,NEW.conversation_id,NEW.worker,NULL,NULL,NEW.metadata->>'turn_id',NEW.tool_use_id,NEW.metadata,NEW.id);
 END IF;
 IF NEW.kind='tool_result' THEN PERFORM record_custom_tool_result(identity,NEW.is_error);RETURN NULL;END IF;
 IF jsonb_typeof(NEW.metadata->'custom_tool_calls')='array' THEN
  FOR item IN SELECT * FROM jsonb_array_elements(NEW.metadata->'custom_tool_calls') LOOP
   IF NULLIF(item->>'registration_id','') IS NOT NULL AND NULLIF(item->>'name','') IS NOT NULL THEN
    PERFORM record_custom_tool_start(item->>'registration_id',item->>'name',identity,item->>'via',NEW.created_at);
   END IF;
  END LOOP;
 ELSE
  SELECT registration_id::text INTO registration FROM tools WHERE key=NEW.tool AND NOT system AND kind<>'builtin';
  IF FOUND THEN PERFORM record_custom_tool_start(registration,NEW.tool,identity,'direct',NEW.created_at);END IF;
 END IF;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS custom_tool_usage_capture ON activity;
CREATE TRIGGER custom_tool_usage_capture AFTER INSERT OR UPDATE ON activity FOR EACH ROW EXECUTE FUNCTION capture_custom_tool_usage();
DROP TRIGGER IF EXISTS custom_tool_usage_capture ON conversation_activities;
CREATE TRIGGER custom_tool_usage_capture AFTER INSERT OR UPDATE ON conversation_activities FOR EACH ROW EXECUTE FUNCTION capture_custom_tool_usage();

-- Manual tests have no Agent activity; retain their own arguments and result.
CREATE TABLE IF NOT EXISTS custom_tool_test_details (
 identity_hash TEXT PRIMARY KEY,call_identity JSONB NOT NULL,arguments TEXT NOT NULL,result TEXT,finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS custom_tool_history_order ON custom_tool_usage(registration_id,started_at DESC);
-- Match retained original events without scanning every task for each call.
CREATE INDEX IF NOT EXISTS activity_tool_history_identity ON activity
 ((md5(tool_call_rollup_identity('task',exploration_id,worker,node_id,main_seg,metadata->>'turn_id',tool_use_id,metadata,id)::text)))
 WHERE kind IN ('tool_use','tool_result');
CREATE INDEX IF NOT EXISTS conversation_tool_history_identity ON conversation_activities
 ((md5(tool_call_rollup_identity('conversation',conversation_id,worker,NULL,NULL,metadata->>'turn_id',tool_use_id,metadata,id)::text)))
 WHERE kind IN ('tool_use','tool_result');
