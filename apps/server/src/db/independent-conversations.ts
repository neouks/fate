import type {Database} from './index.js';

// Both the history and search queries alias conversations as c. Filter before
// pagination, including legacy retests that have no task_id on the conversation.
export const independentConversationSQL = `c.task_id IS NULL
  AND c.agent_key NOT IN ('goals','planner','main','mainagent','worker','retester')
  AND NOT EXISTS (SELECT 1 FROM finding_retests rt WHERE rt.conversation_id=c.id)`;

export async function listConversations(db:Database, scope:'all'|'independent'='all') {
  const independent=scope==='independent';
  const rows=await db.query(`
    SELECT c.*,c.pi_options-'prompt' AS pi_options,a.name AS agent_name,
      (a.id IS NULL OR NOT a.enabled) AS read_only,
      (EXISTS(SELECT 1 FROM conversation_runs r WHERE r.conversation_id=c.id AND r.status IN ('queued','running'))
       ${independent?'':"OR EXISTS(SELECT 1 FROM finding_retests f WHERE f.conversation_id=c.id AND f.status IN ('pending','running'))"}
      ) AS running
    FROM conversations c LEFT JOIN agents a ON a.key=c.agent_key
    ${independent?'WHERE '+independentConversationSQL:''}
    ORDER BY c.pinned_at DESC NULLS LAST,c.updated_at DESC,c.id DESC LIMIT 500`);
  return rows.rows;
}
