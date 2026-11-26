import type {Database} from '../db/index.js';
import {normalizeWorkerInstructions} from './worker-fact-policy.js';
import {normalizePlannerInstructions} from './planner-strategy.js';
import previous from './fixtures/pre-series-incremental.json' with {type:'json'};
import {TOOL_DESCRIPTIONS} from './tool-descriptions.js';
import {describeToolContract} from './tool-description-policy.js';

export const SERIES_INCREMENTAL_MIGRATION='series_incremental_writeback_planning_v1';

/** Upgrade exact shipped fragments, including embedded copies in custom prompts.
 * Append selected versions; never rewrite historical prompts or native sessions. */
export async function migrateSeriesIncremental(db:Database) {
  return db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
    if(await tx.platform().getSetting(SERIES_INCREMENTAL_MIGRATION)==='done')return;
    const rows=(await tx.query(`SELECT a.id,a.key,a.wrapup_prompt,a.task_timeout_wrapup_prompt,p.template_text
      FROM agents a LEFT JOIN agent_prompts p ON p.id=a.current_prompt_id
      WHERE a.key IN ('worker','planner') ORDER BY a.key FOR UPDATE OF a`)).rows;
    for(const row of rows){
      const normalize=row.key==='worker'?normalizeWorkerInstructions:normalizePlannerInstructions;
      const before=String(row.template_text??''),after=normalize(before);
      if(after!==before){
        const saved=(await tx.query(`INSERT INTO agent_prompts(agent_id,version,template_text,note,updated_by)
          SELECT $1,COALESCE(max(version),0)+1,$2,'参考 Series：及时写回结论、按增量规划；保留自定义内容与历史版本','migration'
          FROM agent_prompts WHERE agent_id=$1 RETURNING id`,[row.id,after])).rows[0]!;
        await tx.query('UPDATE agents SET current_prompt_id=$2 WHERE id=$1',[row.id,saved.id]);
      }
      for(const field of ['wrapup_prompt','task_timeout_wrapup_prompt'] as const){
        const before=String(row[field]??''),after=normalize(before);
        if(after!==before)await tx.query(`UPDATE agents SET ${field}=$2 WHERE id=$1`,[row.id,after]);
      }
    }
    // Exact raw and schema-expanded defaults only; custom tool descriptions stay selected.
    await tx.query(`UPDATE tools SET description=$1 WHERE system AND kind='builtin' AND key='record_fact'
      AND description=ANY($2::text[])`,[describeToolContract('record_fact',TOOL_DESCRIPTIONS.record_fact!),
      [previous.fact_description,describeToolContract('record_fact',previous.fact_description)]]);
    await tx.platform().setSetting(SERIES_INCREMENTAL_MIGRATION,'done');
  });
}
