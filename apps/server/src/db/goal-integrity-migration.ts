import {assetContextCTE} from './asset-query.js';
import {COVERAGE_GOAL_PATTERN} from './goal-criteria.js';

// Both the live snapshot and the upgrade check use the same asset scope,
// denominator and evidence set. Only the evidence digest changes.
function coverageFunction(declaration:string,hash:string){
  return `
CREATE OR REPLACE FUNCTION ${declaration} RETURNS JSONB LANGUAGE sql STABLE AS $$
 WITH ${assetContextCTE.replaceAll('$1','p_task')}
 SELECT jsonb_build_object('enabled',COALESCE((SELECT coverage_enabled FROM tasks WHERE id=p_task),false),
  'denominator',count(*),'tested',count(*) FILTER(WHERE a.id IN(SELECT asset_id FROM tested)),
  'evidence_fingerprint',(SELECT md5(COALESCE(string_agg(jsonb_build_array(n.id,${hash},e.asset_id)::text,',' ORDER BY n.id,e.asset_id),'')) FROM exploration_nodes n JOIN exploration_anchors e ON e.node_id=n.id JOIN context_tasks c ON c.exploration_id=n.exploration_id WHERE n.kind IN('fact','finding') AND n.payload->>'finding_kind' IS DISTINCT FROM 'goal_completion' AND e.asset_id IN(SELECT id FROM target)),
  'fingerprint',md5(COALESCE(string_agg(jsonb_build_array(a.id,a.content_version,a.id IN(SELECT asset_id FROM tested))::text,',' ORDER BY a.id),'')))
 FROM assets a JOIN target t ON t.id=a.id;
$$;
`;
}

// The node version is a read cursor. Report-only edits advance both counters
// so pagination sees the change while the execution basis stays stable.
// Namespace the new hashes: a stale raw counter must never become valid again
// just because the material counter later reaches the same numeric value.
export const goalEvidenceRevisionSQL = `
CREATE OR REPLACE FUNCTION goal_evidence_hash(p_id BIGINT) RETURNS TEXT LANGUAGE sql STABLE AS $$
 SELECT 'v2:' || md5(jsonb_build_array(n.payload,n.state,n.content_version-n.report_revision,
                                      f.evidence,f.status,f.evidence_version)::text)
 FROM exploration_nodes n LEFT JOIN findings f ON f.node_id=n.id WHERE n.id=p_id;
$$;
${coverageFunction('goal_coverage_snapshot(p_task BIGINT)','goal_evidence_hash(n.id)')}

-- Convert old proofs only once. Reconstruct the old signed input, never
-- approve the current data merely because the goal still has a met flag.
-- NULL cutoff checks a proof that still matched immediately before upgrade.
CREATE OR REPLACE FUNCTION upgrade_goal_hash(p_id BIGINT,p_at TIMESTAMPTZ) RETURNS TEXT LANGUAGE sql STABLE AS $$
 SELECT md5(jsonb_build_array(n.payload,n.state,
   CASE WHEN p_at IS NULL OR n.report_revision=0 THEN n.content_version
        WHEN n.content_version=n.report_revision THEN COALESCE((
          SELECT max(e.subject_version) FROM exploration_context_events e
          WHERE e.exploration_id=n.exploration_id AND e.node_id=n.id AND e.created_at<=p_at
        ),0)
        ELSE n.content_version END,
   f.evidence,f.status,f.evidence_version)::text)
 FROM exploration_nodes n LEFT JOIN findings f ON f.node_id=n.id WHERE n.id=p_id;
$$;
${coverageFunction('upgrade_goal_coverage(p_task BIGINT,p_at TIMESTAMPTZ)','upgrade_goal_hash(n.id,p_at)')}
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM graph_projection_migrations WHERE version=2) THEN
   UPDATE goal_acceptance p
   SET evidence_hash=goal_evidence_hash(p.evidence_id),
       coverage=CASE WHEN p.method='coverage' THEN goal_coverage_snapshot(p.task_id) ELSE p.coverage END
   FROM tasks t JOIN exploration_nodes g ON g.exploration_id=t.exploration_id AND g.kind='goal'
   WHERE p.task_id=t.id AND p.goal_id=g.id AND t.deleted_at IS NULL AND p.status='approved'
     AND g.state='met' AND p.goal_hash=goal_text_hash(g.id)
     AND p.method=goal_verification_method(g.payload)
     AND EXISTS (
       SELECT 1 FROM (VALUES (NULL::timestamptz),(p.created_at)) cutoff(at_time)
       WHERE p.evidence_hash=upgrade_goal_hash(p.evidence_id,cutoff.at_time)
         AND (p.method='evidence' OR p.coverage=upgrade_goal_coverage(p.task_id,cutoff.at_time))
     );
   INSERT INTO graph_projection_migrations(version) VALUES(2);
 END IF;
END $$;
DROP FUNCTION upgrade_goal_coverage(BIGINT,TIMESTAMPTZ);
DROP FUNCTION upgrade_goal_hash(BIGINT,TIMESTAMPTZ);
`;

/** The exact coverage projection used by assetCoverage. No model-provided counts. */
export const goalIntegritySQL = `
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS goal_operator TEXT NOT NULL DEFAULT 'AND' CHECK(goal_operator IN ('AND','OR'));
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS manual_completed BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE findings ADD COLUMN IF NOT EXISTS goal_id BIGINT;
ALTER TABLE findings ADD COLUMN IF NOT EXISTS goal_completion JSONB;
CREATE UNIQUE INDEX IF NOT EXISTS findings_goal_completion ON findings(task_id,goal_id) WHERE goal_id IS NOT NULL;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_status_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_status_check CHECK(status IN ('created','running','paused','done','failed','timeout','needs_attention'));
CREATE TABLE IF NOT EXISTS goal_acceptance (
 id BIGSERIAL PRIMARY KEY,
 task_id BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, goal_id BIGINT NOT NULL,
 goal_hash TEXT NOT NULL, goal_text TEXT NOT NULL,
 evidence_id BIGINT NOT NULL, evidence_hash TEXT NOT NULL,
 method TEXT NOT NULL CHECK(method IN ('coverage','evidence')),
 status TEXT NOT NULL CHECK(status IN ('approved','invalidated')),
 coverage JSONB, note TEXT NOT NULL DEFAULT '', source_call TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(), reviewed_at TIMESTAMPTZ,
 reviewed_by TEXT
);
ALTER TABLE goal_acceptance ADD COLUMN IF NOT EXISTS completion_finding_id BIGINT REFERENCES findings(id) ON DELETE SET NULL;
-- Keep historical review metadata, but retire the approval workflow. Pending or
-- rejected proofs must be resubmitted against current evidence; never auto-approve
-- old requests or restart their tasks during migration.
ALTER TABLE goal_acceptance DROP CONSTRAINT IF EXISTS goal_acceptance_method_check;
ALTER TABLE goal_acceptance DROP CONSTRAINT IF EXISTS goal_acceptance_status_check;
UPDATE goal_acceptance SET method='evidence' WHERE method='manual';
UPDATE goal_acceptance SET status='invalidated' WHERE status IN ('pending','rejected');
ALTER TABLE goal_acceptance ADD CONSTRAINT goal_acceptance_method_check CHECK(method IN ('coverage','evidence'));
ALTER TABLE goal_acceptance ADD CONSTRAINT goal_acceptance_status_check CHECK(status IN ('approved','invalidated'));
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS status_reason TEXT NOT NULL DEFAULT '';
UPDATE tasks SET status_reason='目标证明需按当前证据重新提交，当前没有可执行工作'
 WHERE status='needs_attention' AND status_reason='目标证据已提交，等待人工确认；无待执行工作';
CREATE INDEX IF NOT EXISTS goal_acceptance_latest ON goal_acceptance(goal_id,id DESC);
DROP TRIGGER IF EXISTS goal_acceptance_projection ON goal_acceptance;
CREATE TRIGGER goal_acceptance_projection AFTER INSERT OR UPDATE OR DELETE ON goal_acceptance FOR EACH ROW EXECUTE FUNCTION invalidate_graph_projection();
CREATE TABLE IF NOT EXISTS task_state_corrections (
 id BIGSERIAL PRIMARY KEY,task_id BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 old_status TEXT NOT NULL,new_status TEXT NOT NULL,reason TEXT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE exploration_nodes ADD COLUMN IF NOT EXISTS acceptance_revision BIGINT NOT NULL DEFAULT 1;
CREATE OR REPLACE FUNCTION advance_goal_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.kind='goal' AND (OLD.payload->>'text',OLD.payload->>'vulnclass') IS DISTINCT FROM (NEW.payload->>'text',NEW.payload->>'vulnclass') THEN
  NEW.acceptance_revision:=OLD.acceptance_revision+1;
  NEW.state:='open';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS goal_acceptance_revision ON exploration_nodes;
CREATE TRIGGER goal_acceptance_revision BEFORE UPDATE OF payload ON exploration_nodes FOR EACH ROW EXECUTE FUNCTION advance_goal_revision();
CREATE OR REPLACE FUNCTION goal_text_hash(p_id BIGINT) RETURNS TEXT LANGUAGE sql STABLE AS $$
 SELECT md5(jsonb_build_array(acceptance_revision,payload->>'text',payload->>'vulnclass')::text)
 FROM exploration_nodes WHERE id=p_id AND kind='goal';
$$;
-- Derive the required verification from the goal, not the historical proof's
-- method. Old coverage goals accidentally accepted as evidence must fail closed.
CREATE OR REPLACE FUNCTION goal_verification_method(p_payload JSONB) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE WHEN COALESCE(p_payload->>'text','') ~ '${COVERAGE_GOAL_PATTERN}' THEN 'coverage' ELSE 'evidence' END;
$$;
-- Preserve proof contents and review metadata, invalidate only the mismatched
-- acceptance, and let the existing projection trigger expire cached goal state.
-- No task is queued or resumed as part of this correction.
UPDATE goal_acceptance p SET status='invalidated' FROM exploration_nodes g
 WHERE g.id=p.goal_id AND g.kind='goal' AND p.status='approved'
 AND p.method<>goal_verification_method(g.payload);
${goalEvidenceRevisionSQL}
CREATE OR REPLACE FUNCTION goal_acceptance_valid(p_id BIGINT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
 SELECT COALESCE((SELECT p.status='approved' AND p.goal_hash=goal_text_hash(p.goal_id)
  AND p.method=goal_verification_method(g.payload)
  AND p.evidence_hash=goal_evidence_hash(p.evidence_id)
  AND g.kind='goal' AND g.state='met' AND g.exploration_id=t.exploration_id AND t.deleted_at IS NULL
  AND e.kind IN('fact','finding') AND e.state='confirmed'
  AND COALESCE(e.payload->>'observation_type','observed') NOT IN('inferred','unknown')
  AND (p.method='coverage' OR COALESCE(e.payload->>'observation_type','observed')<>'negative')
  AND COALESCE(e.payload->>'acceptance_status','')<>'unverified'
  AND exploration_node_readable(e.exploration_id,e.id)
  AND (e.exploration_id=t.exploration_id OR EXISTS(SELECT 1 FROM task_relations r JOIN tasks s ON s.id=r.source_task_id
    WHERE r.task_id=t.id AND s.exploration_id=e.exploration_id AND s.deleted_at IS NULL))
  AND (p.method='evidence' OR (p.coverage=goal_coverage_snapshot(p.task_id)
    AND p.coverage->>'enabled'='true' AND (p.coverage->>'denominator')::bigint>0
    AND (p.coverage->>'tested')::bigint=(p.coverage->>'denominator')::bigint))
 FROM goal_acceptance p JOIN tasks t ON t.id=p.task_id JOIN exploration_nodes g ON g.id=p.goal_id
 JOIN exploration_nodes e ON e.id=p.evidence_id WHERE p.id=p_id),false);
$$;
CREATE OR REPLACE FUNCTION task_goal_progress(p_exp BIGINT)
RETURNS TABLE(total BIGINT,met BIGINT,ready BOOLEAN) LANGUAGE sql STABLE AS $$
 WITH counts AS (
  SELECT count(*) total,count(*) FILTER(WHERE goal_acceptance_valid((SELECT id FROM goal_acceptance p WHERE p.goal_id=g.id ORDER BY id DESC LIMIT 1))) met
  FROM exploration_nodes g WHERE exploration_id=p_exp AND kind='goal'
 )
 SELECT counts.total,counts.met,counts.total>0 AND NOT EXISTS(
  SELECT 1 FROM tasks t JOIN goals_bootstrap b ON b.task_id=t.id WHERE t.exploration_id=p_exp AND b.phase<>'completed') FROM counts;
$$;
-- One completion predicate shared by the scheduler, API and database guard.
CREATE OR REPLACE FUNCTION goal_rule_satisfied(p_total BIGINT,p_met BIGINT,p_ready BOOLEAN,p_operator TEXT)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
 SELECT COALESCE(p_ready AND p_total>0 AND CASE p_operator WHEN 'OR' THEN p_met>0 WHEN 'AND' THEN p_met=p_total ELSE false END,false);
$$;
CREATE OR REPLACE FUNCTION task_goals_satisfied(p_exp BIGINT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
 SELECT COALESCE((SELECT goal_rule_satisfied(p.total,p.met,p.ready,t.goal_operator)
 FROM tasks t CROSS JOIN LATERAL task_goal_progress(t.exploration_id) p
 WHERE t.exploration_id=p_exp AND t.deleted_at IS NULL),false);
$$;
CREATE OR REPLACE FUNCTION goal_display_state(p_goal BIGINT) RETURNS TEXT LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN goal_acceptance_valid(p.id) THEN 'met'
 ELSE 'open' END FROM (SELECT 1) placeholder LEFT JOIN LATERAL
 (SELECT * FROM goal_acceptance WHERE goal_id=p_goal ORDER BY id DESC LIMIT 1) p ON true;
$$;
CREATE OR REPLACE FUNCTION change_task_goal_operator() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.goal_operator IS NOT DISTINCT FROM OLD.goal_operator THEN RETURN NEW; END IF;
 IF NEW.status='done' AND NOT NEW.manual_completed AND NOT EXISTS(SELECT 1 FROM task_goal_progress(NEW.exploration_id)
   WHERE goal_rule_satisfied(total,met,ready,NEW.goal_operator)) THEN
  NEW.status:='needs_attention'; NEW.completed_at:=NULL; NEW.queued:=false;
  NEW.status_reason:='目标完成条件已变更，等待重新核验';
  INSERT INTO task_state_corrections(task_id,old_status,new_status,reason)
    VALUES(OLD.id,OLD.status,NEW.status,NEW.status_reason);
 END IF;
 UPDATE explorations SET published_revision=published_revision+1 WHERE id=NEW.exploration_id;
 INSERT INTO blackboard_wakeups(exploration_id,event_key,kind)
   VALUES(NEW.exploration_id,'goal-policy:'||txid_current()::text,'control_changed') ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS task_goal_operator_change ON tasks;
CREATE TRIGGER task_goal_operator_change BEFORE UPDATE OF goal_operator ON tasks
 FOR EACH ROW EXECUTE FUNCTION change_task_goal_operator();
-- Final authority, including direct legacy setters. Never accept a bare met flag.
CREATE OR REPLACE FUNCTION guard_task_success() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.status<>'done' THEN NEW.manual_completed:=false; END IF;
 IF NEW.status='done' AND NOT NEW.manual_completed AND NOT (NEW.auto_scenario IS NOT NULL AND NEW.auto_finish_requested_at IS NOT NULL) AND NOT EXISTS(
  SELECT 1 FROM task_goal_progress(NEW.exploration_id) WHERE goal_rule_satisfied(total,met,ready,NEW.goal_operator))
 THEN RAISE EXCEPTION '目标完成条件尚未满足，请按实际证据调用 prove_goal' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS task_success_guard ON tasks;
CREATE TRIGGER task_success_guard BEFORE INSERT OR UPDATE OF status,manual_completed ON tasks FOR EACH ROW EXECUTE FUNCTION guard_task_success();
CREATE OR REPLACE FUNCTION invalidate_completed_task_goals() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE eid BIGINT;
BEGIN
 IF TG_OP='UPDATE' AND (OLD.payload->>'text',OLD.payload->>'vulnclass') IS NOT DISTINCT FROM (NEW.payload->>'text',NEW.payload->>'vulnclass') THEN RETURN NEW; END IF;
 eid:=CASE WHEN TG_OP='DELETE' THEN OLD.exploration_id ELSE NEW.exploration_id END;
 IF (CASE WHEN TG_OP='DELETE' THEN OLD.kind ELSE NEW.kind END)<>'goal' THEN RETURN NULL; END IF;
 WITH previous AS (SELECT id,status FROM tasks WHERE exploration_id=eid AND status IN ('done','failed','timeout')), changed AS (
  UPDATE tasks SET status='needs_attention',status_reason='目标已变更，旧完成结论失效；等待重新核验',paused=false,queued=false,completed_at=NULL
  WHERE exploration_id=eid AND status IN ('done','failed','timeout') AND NOT manual_completed AND auto_scenario IS NULL AND deleted_at IS NULL RETURNING id
 ) INSERT INTO task_state_corrections(task_id,old_status,new_status,reason)
 SELECT changed.id,previous.status,'needs_attention','目标变更，不自动恢复执行' FROM changed JOIN previous USING(id);
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS goal_change_invalidates_success ON exploration_nodes;
CREATE TRIGGER goal_change_invalidates_success AFTER INSERT OR UPDATE OF payload OR DELETE ON exploration_nodes
 FOR EACH ROW EXECUTE FUNCTION invalidate_completed_task_goals();
CREATE OR REPLACE FUNCTION task_display_status(p_task BIGINT) RETURNS TEXT LANGUAGE sql STABLE AS $$
 SELECT CASE
 WHEN t.status='done' AND t.manual_completed THEN 'done'
 WHEN t.status='done' AND t.auto_scenario IS NOT NULL AND t.auto_finish_requested_at IS NOT NULL THEN 'done'
 WHEN EXISTS(SELECT 1 FROM runtime_task_commands c WHERE c.task_id=t.id AND c.command='pause' AND c.status='pending') THEN 'pausing'
 WHEN t.paused THEN 'paused'
 WHEN t.status='done' AND NOT task_goals_satisfied(t.exploration_id) THEN 'needs_attention'
 WHEN t.status IN ('done','failed','timeout','needs_attention') THEN t.status
 WHEN t.queued THEN 'queued'
 WHEN t.status='running' AND task_chain_exhausted(t.id) THEN 'needs_attention'
 WHEN t.status='running' AND NOT EXISTS(SELECT 1 FROM engine_task_leases l WHERE l.task_id=t.id AND l.expires_at>now()) THEN 'needs_attention'
 ELSE t.status END FROM tasks t WHERE t.id=p_task;
$$;
CREATE OR REPLACE FUNCTION task_display_reason(p_task BIGINT) RETURNS TEXT LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN t.status='done' AND t.manual_completed THEN '用户手工标记完成'
 WHEN t.paused THEN COALESCE(t.status_reason,'')
 WHEN t.status='done' AND t.auto_scenario IS NOT NULL AND t.auto_finish_requested_at IS NOT NULL THEN '自动场景已完成'
 WHEN t.status='done' AND NOT task_goals_satisfied(t.exploration_id) THEN '目标证明已失效，请按实际证据重新验收'
 WHEN t.status='running' AND task_display_status(t.id)='needs_attention' AND task_chain_exhausted(t.id)
  THEN '任务模型候补链已耗尽，请切换模型，或在恢复额度后点击“恢复”重试'
 WHEN task_display_status(t.id)='needs_attention' THEN COALESCE(NULLIF(t.status_reason,''),
  '当前没有有效执行租约，等待处理') ELSE '' END
 FROM tasks t WHERE t.id=p_task;
$$;
`;
