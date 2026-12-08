-- Retrieval associations are not affected-asset claims and never count as coverage.
-- Explicit evidence anchors win. Legacy unbound evidence can be found through
-- its own originating intent; never infer associations from arbitrary prose.
CREATE OR REPLACE VIEW exploration_context_assets AS
WITH explicit AS NOT MATERIALIZED (
 SELECT node_id,asset_id FROM exploration_anchors
 UNION
 SELECT n.id,a.id FROM findings f JOIN exploration_nodes n ON n.id=f.node_id
 JOIN tasks t ON t.id=f.task_id AND t.exploration_id=n.exploration_id
 CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(f.asset_ids)='array' THEN f.asset_ids ELSE '[]'::jsonb END) v
 JOIN assets a ON a.id=CASE WHEN jsonb_typeof(v.value)='number' AND v.value::text ~ '^[1-9][0-9]{0,17}$' THEN (v.value::text)::bigint END
), origins AS NOT MATERIALIZED (
 SELECT n.id node_id,i.id intent_id FROM exploration_nodes n
 JOIN exploration_nodes i ON i.exploration_id=n.exploration_id AND i.kind='intent'
  AND i.id=CASE WHEN n.payload->>'from_intent' ~ '^[1-9][0-9]{0,17}$' THEN (n.payload->>'from_intent')::bigint END
 WHERE n.kind IN ('fact','finding')
 UNION
 SELECT n.id,i.id FROM exploration_edges e
 JOIN exploration_nodes n ON n.id=e.dst_id AND n.exploration_id=e.exploration_id AND n.kind IN ('fact','finding')
 JOIN exploration_nodes i ON i.id=e.src_id AND i.exploration_id=e.exploration_id AND i.kind='intent'
 WHERE e.rel='yields'
)
SELECT node_id,asset_id,'explicit'::text AS binding FROM explicit
UNION
SELECT n.id,a.asset_id,'intent_context'::text FROM exploration_nodes n
JOIN origins o ON o.node_id=n.id
JOIN exploration_anchors a ON a.node_id=o.intent_id
WHERE n.kind IN ('fact','finding') AND NOT EXISTS(SELECT 1 FROM explicit x WHERE x.node_id=n.id);
