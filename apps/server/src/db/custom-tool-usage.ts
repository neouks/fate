import {randomUUID} from 'node:crypto';
import type {Database} from './index.js';
import {classifyCustomToolCalls,type CustomToolCall,type CustomToolIdentity} from '../pi/custom-tool-usage.js';

export async function customToolUsageCatalog(db:Database):Promise<CustomToolIdentity[]> {
 const {rows}=await db.query("SELECT registration_id::text,key,exec->>'tool_path' AS tool_path FROM tools WHERE NOT system AND kind<>'builtin'");
 return rows as CustomToolIdentity[];
}

/** Historical attempts are matched only from retained start arguments. The
 * identity is shared with live delivery, so recovery/backfill cannot add twice. */
export async function backfillCustomToolUsage(db:Database){
 if((await db.query('SELECT completed FROM custom_tool_usage_backfill WHERE singleton')).rows[0]?.completed)return;
 await db.transaction(async tx=>{
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('custom-tool-usage-backfill',0))");
  if((await tx.query('SELECT completed FROM custom_tool_usage_backfill WHERE singleton')).rows[0]?.completed)return;
  const catalog=await customToolUsageCatalog(tx);
  for(const scope of ['task','conversation'] as const){
   const table=scope==='task'?'activity':'conversation_activities';
   const identity=`tool_call_rollup_identity('${scope}',${scope==='task'?'exploration_id':'conversation_id'},worker,${scope==='task'?'node_id,main_seg':'NULL,NULL'},metadata->>'turn_id',tool_use_id,metadata,id)`;
   let after=0;
   for(;;){
    const {rows}=await tx.query(`SELECT id,tool,detail,created_at,metadata,${identity} AS identity FROM ${table}
      WHERE id>$1 AND kind='tool_use' AND (tool=ANY($2::text[]) OR metadata ? 'custom_tool_calls'
       OR tool IN ('bash','shell_open') AND EXISTS(SELECT 1 FROM unnest($3::text[]) p WHERE strpos(detail,p)>0))
      ORDER BY id LIMIT 250`,[after,catalog.map(t=>t.key),catalog.flatMap(t=>t.tool_path?[JSON.stringify(t.tool_path).slice(1,-1)]:[])]);
    if(!rows.length)break;
    for(const row of rows){
     let args:unknown;try{args=JSON.parse(String(row.detail));}catch{ /* Direct tool names still identify malformed requests. */ }
     const saved=(row.metadata as {custom_tool_calls?:CustomToolCall[]}|null)?.custom_tool_calls;
     const refs=Array.isArray(saved)?saved:classifyCustomToolCalls(String(row.tool),args,catalog);
     for(const ref of refs)await tx.query('SELECT record_custom_tool_start($1,$2,$3::jsonb,$4,$5)',
      [ref.registration_id,ref.name,JSON.stringify(row.identity),'historical_'+ref.via,row.created_at]);
    }
    after=Number(rows.at(-1)!.id);
   }
   // Resolve only calls attributed above. No command is executed by backfill.
   await tx.query(`SELECT record_custom_tool_result(${identity},is_error) FROM ${table}
    WHERE kind='tool_result' AND EXISTS(SELECT 1 FROM custom_tool_usage u WHERE u.identity_hash=md5((${identity})::text) AND u.call_identity=${identity})`);
  }
  await tx.query('UPDATE custom_tool_usage_backfill SET completed=true WHERE singleton');
 });
}
export async function customToolUsageStats(db:Database){
 await backfillCustomToolUsage(db);
 const {rows}=await db.query(`SELECT registration_id,count(*)::int AS calls,
  count(*) FILTER(WHERE outcome='succeeded')::int AS succeeded,
  count(*) FILTER(WHERE outcome='failed')::int AS failed,
  count(*) FILTER(WHERE outcome='unknown')::int AS unknown FROM custom_tool_usage GROUP BY registration_id`);
 return new Map(rows.map(row=>[String(row.registration_id),row]));
}
export async function beginCustomToolTest(db:Database,key:string|undefined,registrationID:string|undefined){
 if(!key)return;
 if(!registrationID)throw Object.assign(new Error('缺少工具登记标识，请刷新工具列表'),{statusCode:400});
 const row=(await db.query("SELECT registration_id::text,key FROM tools WHERE key=$1 AND registration_id::text=$2 AND NOT system",[key,registrationID])).rows[0];
 if(!row)throw Object.assign(new Error('工具已改名或删除，请刷新后重试'),{statusCode:409});
 const identity=JSON.stringify(['test',randomUUID()]);
 await db.query('SELECT record_custom_tool_start($1,$2,$3::jsonb,$4,now())',[registrationID,key,identity,'test']);
 return identity;
}
