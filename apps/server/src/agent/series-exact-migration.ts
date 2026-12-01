import type {Database} from '../db/index.js';
import {SERIES_PROMPT_VERSION,SERIES_PROMPT_KEYS,SERIES_ROLE_PROMPTS,SERIES_WRAPUPS,SERIES_TIMEOUTS} from './series-exact-prompts.js';

/** Explicit one-time replacement requested by the operator. History and old
 * closing prompts are retained; later edits/rollbacks survive future startups. */
export async function migrateExactSeriesPrompts(db:Database){
 const roles=SERIES_PROMPT_KEYS.filter(key=>key!=='reporter');
 await db.transaction(async tx=>{
  await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
  if(await tx.platform().getSetting(SERIES_PROMPT_VERSION)==='done')return;
  const rows=(await tx.query(`SELECT a.id,a.key,a.current_prompt_id,a.wrapup_prompt,a.task_timeout_wrapup_prompt,p.template_text
   FROM agents a LEFT JOIN agent_prompts p ON p.id=a.current_prompt_id
   WHERE a.key=ANY($1::text[]) ORDER BY a.key FOR UPDATE OF a`,[roles])).rows;
  for(const key of roles)if(!rows.some(row=>row.key===key))throw new Error(`Series prompt migration: missing agent ${key}`);
  await tx.platform().setSetting(SERIES_PROMPT_VERSION+'_previous',JSON.stringify(rows));
  for(const row of rows){
   const role=row.key as typeof SERIES_PROMPT_KEYS[number],template=SERIES_ROLE_PROMPTS[role];
   if(row.template_text!==template){
    const next=(await tx.query(`INSERT INTO agent_prompts(agent_id,version,template_text,note,updated_by)
     SELECT $1,COALESCE(max(version),0)+1,$2,$3,'migration' FROM agent_prompts WHERE agent_id=$1 RETURNING id`,
     [row.id,template,SERIES_PROMPT_VERSION+'：原文迁移，仅适配工具；保留历史版本'])).rows[0]!;
    await tx.query('UPDATE agents SET current_prompt_id=$2 WHERE id=$1',[row.id,next.id]);
   }
   await tx.query('UPDATE agents SET wrapup_prompt=$2,task_timeout_wrapup_prompt=$3 WHERE id=$1',
    [row.id,SERIES_WRAPUPS[role],role==='worker'||role==='planner'?SERIES_TIMEOUTS[role]:'']);
  }
  await tx.platform().setSetting(SERIES_PROMPT_VERSION,'done');
 });
}
