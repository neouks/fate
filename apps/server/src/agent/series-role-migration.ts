import type {Database} from '../db/index.js';
import {normalizeSeriesRoleInstructions,MAIN_DIRECTION_GUIDANCE} from './series-role-policy.js';

export const SERIES_ROLE_MIGRATION='series_role_directions_v1';
const MAIN_LINE='按需查询态势与证据。新工作用 add_intent，已有意图用 dispatch_intents；下发后宿主生成真实回执并结束当前轮，Worker 结果回传原会话。运行中的 Worker 可用 steer_work 纠偏。目标和约束分别用 set_goals/set_constraints 保存，不增加用户未要求的目标。';
/** Append selected versions for known shipped content; never rewrite history or sessions. */
export async function migrateSeriesRolePrompts(db:Database){
  await db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
    if(await tx.platform().getSetting(SERIES_ROLE_MIGRATION)==='done')return;
    const rows=(await tx.query(`SELECT a.id,a.key,a.wrapup_prompt,a.task_timeout_wrapup_prompt,p.template_text
      FROM agents a LEFT JOIN agent_prompts p ON p.id=a.current_prompt_id
      WHERE a.key IN ('planner','worker','mainagent') ORDER BY a.key FOR UPDATE OF a`)).rows;
    for(const row of rows){
      const before=String(row.template_text??'');let after=normalizeSeriesRoleInstructions(before);
      if(row.key==='mainagent'&&after.includes(MAIN_LINE)&&!after.includes(MAIN_DIRECTION_GUIDANCE))after=after.replace(MAIN_LINE,MAIN_LINE+'\n'+MAIN_DIRECTION_GUIDANCE);
      if(after!==before){
        const saved=(await tx.query(`INSERT INTO agent_prompts(agent_id,version,template_text,note,updated_by)
          SELECT $1,COALESCE(max(version),0)+1,$2,'参考 Series 三角色：多路线规划、意图内合理尝试、主 Agent 观察操舵','migration'
          FROM agent_prompts WHERE agent_id=$1 RETURNING id`,[row.id,after])).rows[0]!;
        await tx.query('UPDATE agents SET current_prompt_id=$2 WHERE id=$1',[row.id,saved.id]);
      }
      for(const field of ['wrapup_prompt','task_timeout_wrapup_prompt'] as const){
        const before=String(row[field]??''),after=normalizeSeriesRoleInstructions(before);
        if(after!==before)await tx.query(`UPDATE agents SET ${field}=$2 WHERE id=$1`,[row.id,after]);
      }
    }
    await tx.platform().setSetting(SERIES_ROLE_MIGRATION,'done');
  });
}
