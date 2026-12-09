import type {Database} from '../db/index.js';
import {CONSTRAINT_TOOL_DESCRIPTION} from './constraint-policy.js';
export const SERIES_GOALS_MIGRATION='goals_series_single_session_v1';
export const PREVIOUS_CONSTRAINT_DESCRIPTION="保存用户明确的操作要求，text/source_quote 必须为任务原文或本轮用户消息中的完整段落，保留例外和原有语气。每项只引用一个完整段落，不拼接；空行分段，单换行仍属同段，保留真实换行（非字面量 \\n）。无空行则引用整个字段，不带宿主添加的【任务描述】等标题。不能把目标 URL 改写成仅限该地址；allow 不默认排他。";
export async function migrateGoalConstraintToolDescription(db:Database){
 await db.transaction(async tx=>{
  await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
  if(await tx.platform().getSetting(SERIES_GOALS_MIGRATION)==='done')return;
  await tx.query("UPDATE tools SET description=$1 WHERE key='set_constraints' AND description=$2",[CONSTRAINT_TOOL_DESCRIPTION,PREVIOUS_CONSTRAINT_DESCRIPTION]);
  await tx.platform().setSetting(SERIES_GOALS_MIGRATION,'done');
 });
}
