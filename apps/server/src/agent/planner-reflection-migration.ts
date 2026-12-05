import type {Database} from '../db/index.js';
import {PLANNER_DEFAULT_PROMPT} from './planner-default-prompt.js';
import {SERIES_ROLE_PROMPTS} from './series-exact-prompts.js';

const KEY='planner_reflection_default_v1';

/** Upgrade only the selected shipped default; retain custom text and history. */
export async function migratePlannerReflectionPrompt(db:Database):Promise<void>{
  await db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
    if(await tx.platform().getSetting(KEY)==='done')return;
    const row=(await tx.query(`SELECT a.id,p.template_text FROM agents a
      LEFT JOIN agent_prompts p ON p.id=a.current_prompt_id
      WHERE a.key='planner' FOR UPDATE OF a`)).rows[0];
    if(row?.template_text===SERIES_ROLE_PROMPTS.planner){
      const saved=(await tx.query(`INSERT INTO agent_prompts(agent_id,version,template_text,note,updated_by)
        SELECT $1,COALESCE(max(version),0)+1,$2,'更新 Planner 默认提示词：意图结束后反思审查；保留历史版本','migration'
        FROM agent_prompts WHERE agent_id=$1 RETURNING id`,[row.id,PLANNER_DEFAULT_PROMPT])).rows[0]!;
      await tx.query('UPDATE agents SET current_prompt_id=$2 WHERE id=$1',[row.id,saved.id]);
    }
    await tx.platform().setSetting(KEY,'done');
  });
}
