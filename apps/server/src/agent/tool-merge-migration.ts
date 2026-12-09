import type {Database} from '../db/index.js';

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
