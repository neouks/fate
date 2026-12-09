import type {Database} from './index.js';
import {TOOL_DESCRIPTIONS,effectiveToolDescription} from '../agent/tool-descriptions.js';

/** Upgrade legacy tool bindings and retire staged planning data. */
export async function migrateArtex(db:Database){
 await db.transaction(async tx=>{
  await tx.query('SELECT pg_advisory_xact_lock(4200000019)');
  if(await tx.platform().getSetting('pi_artex_alignment_v1')==='done')return;
  const previous=(await tx.query("SELECT to_jsonb(t) - 'registration_id' config FROM tools t WHERE key IN ('record_plan_decision','write','edit','record_fact','report_finding','insert_assets','http_request','traffic_body')")).rows;
  await tx.platform().setSetting('pi_artex_previous_tools',JSON.stringify(previous));
  for(const row of (await tx.query("SELECT key,description FROM tools WHERE system AND kind='builtin'")).rows){
   const resolved=effectiveToolDescription(String(row.key),TOOL_DESCRIPTIONS[String(row.key)]??String(row.description),row.description);
   if(resolved.source==='builtin'&&resolved.description!==row.description)await tx.query('UPDATE tools SET description=$2 WHERE key=$1',[row.key,resolved.description]);
  }
  const bindings:Array<[string[],string[],string[]]>=[
   [['write','edit'],['worker','pentest'],['planner','mainagent']],
   [['record_fact','report_finding','insert_assets'],['worker'],['mainagent']],
   [['http_request'],['worker','pentest','retester'],['planner','mainagent']],
   [['traffic_body'],['worker','pentest','reporter','retester'],['planner','mainagent']],
  ];
  for(const [keys,before,added] of bindings)await tx.query("UPDATE tools SET agents=agents||$3::jsonb WHERE key=ANY($1::text[]) AND agents=$2::jsonb AND enabled",[keys,JSON.stringify(before),JSON.stringify(added)]);
  await tx.query("DELETE FROM tools WHERE key='record_plan_decision' AND kind='builtin' AND system");
  // Old staged proposals remain readable but require explicit revalidation.
  await tx.query(`UPDATE exploration_nodes SET payload=payload||'{"needs_replanning":true,"dispatch_requested":false}'::jsonb
   WHERE kind='intent' AND state='open' AND origin='planner' AND payload ? 'planning_round' AND payload->>'dispatch_requested' IS DISTINCT FROM 'true'`);
  await tx.query("DELETE FROM engine_worker_slots WHERE phase IN ('planning','ready')");
  await tx.query("UPDATE blackboard_planning_rounds SET status='rejected' WHERE status='planning'");
  await tx.platform().setSetting('pi_artex_alignment_v1','done');
 });
}
