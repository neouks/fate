import type {Database} from '../db/index.js';
import {SERIES_ROLE_PROMPTS} from './series-exact-prompts.js';

export const MERGED_TOOL_NAMES = {
  record_conversation_fact:'record_fact',
  report_conversation_finding:'report_finding',
  search_finding_traffic:'traffic_search',
  add_task_hint:'add_hint',
} as const;

export function mergedGrants(canonical:{enabled:boolean;agents:unknown},legacy:{enabled:boolean;agents:unknown}) {
  const roles=(agents:unknown)=>Array.isArray(agents)?agents.filter((role):role is string=>typeof role==='string'):[];
  const agents=[...new Set([...roles(canonical.agents),...(legacy.enabled?roles(legacy.agents):[])])];
  return {enabled:canonical.enabled,agents};
}

export async function migrateMergedTools(db:Database) {
  await db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(4200000026)');
    if(await tx.platform().getSetting('merged_domain_tools_v1')==='done')return;
    const aliases=Object.keys(MERGED_TOOL_NAMES);
    await tx.query(`INSERT INTO settings(key,value)
      SELECT 'merged_domain_tools_v1_previous',jsonb_agg(to_jsonb(t) ORDER BY key)::text
      FROM tools t WHERE system AND kind='builtin' AND key=ANY($1::text[]) HAVING count(*)>0
      ON CONFLICT(key) DO NOTHING`,[aliases]);
    const rows=(await tx.query(`SELECT key,enabled,agents FROM tools
      WHERE system AND kind='builtin' AND key=ANY($1::text[]) FOR UPDATE`,
      [[...aliases,...Object.values(MERGED_TOOL_NAMES)]])).rows;
    const byName=new Map(rows.map(row=>[String(row.key),row]));
    for(const [alias,canonical] of Object.entries(MERGED_TOOL_NAMES)){
      const old=byName.get(alias),current=byName.get(canonical);
      if(!old||!current)continue;
      const grant=mergedGrants(current as {enabled:boolean;agents:unknown},old as {enabled:boolean;agents:unknown});
      await tx.query('UPDATE tools SET enabled=$2,agents=$3::jsonb WHERE key=$1 AND system AND kind=\'builtin\'',
        [canonical,grant.enabled,JSON.stringify(grant.agents)]);
      byName.set(canonical,{...current,...grant});
    }
    await tx.query("DELETE FROM tools WHERE system AND kind='builtin' AND key=ANY($1::text[])",[aliases]);
    await tx.platform().setSetting('merged_domain_tools_v1','done');
  });
}

export async function migrateMergedToolPrompt(db:Database) {
  const updates=[
    {role:'pentest',current:SERIES_ROLE_PROMPTS.pentest,previous:SERIES_ROLE_PROMPTS.pentest.replace('report_finding','report_conversation_finding')},
    {role:'auto',current:SERIES_ROLE_PROMPTS.auto,previous:SERIES_ROLE_PROMPTS.auto.replace('add_hint 给任务注入提示','add_task_hint 给任务注入提示')},
  ];
  await db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
    if(await tx.platform().getSetting('merged_domain_tools_prompt_v1')==='done')return;
    for(const {role,current,previous} of updates){
      const row=(await tx.query(`SELECT a.id,p.template_text FROM agents a
        LEFT JOIN agent_prompts p ON p.id=a.current_prompt_id WHERE a.key=$1 FOR UPDATE OF a`,[role])).rows[0];
      if(row?.template_text!==previous)continue;
      const saved=(await tx.query(`INSERT INTO agent_prompts(agent_id,version,template_text,note,updated_by)
        SELECT $1,COALESCE(max(version),0)+1,$2,'合并重复工具名称；保留旧提示词版本','migration'
        FROM agent_prompts WHERE agent_id=$1 RETURNING id`,[row.id,current])).rows[0]!;
      await tx.query('UPDATE agents SET current_prompt_id=$2 WHERE id=$1',[row.id,saved.id]);
    }
    await tx.platform().setSetting('merged_domain_tools_prompt_v1','done');
  });
}
