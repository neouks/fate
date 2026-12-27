import type {Database} from './index.js';

export type UsageScope={roles?:string[];taskOnly?:boolean;taskIDs?:number[];taskID?:number;conversationID?:number;intentID?:number;mainSegment?:number;runtimeID?:string;turnID?:string;turnIDs?:string[]};
export const USAGE_VERSION='usage-v2';

/** The capture triggers maintain new rows. Import pre-trigger history only once.
 * A failed import rolls back the marker, so the next startup can retry. */
export async function backfillUsageLedger(db:Database){
 await db.transaction(async tx=>{
  const claim=await tx.query('INSERT INTO usage_ledger_migrations(version) VALUES(1) ON CONFLICT DO NOTHING');
  if(claim.rowCount)await importLegacyUsage(tx);
 });
}

async function importLegacyUsage(db:Database){
 await db.query(`INSERT INTO llm_usage_ledger(request_id,audit_id,task_id,conversation_id,intent_id,main_seg,runtime_id,turn_id,scope_key,worker_name,role,purpose,profile_id,model,status,usage,quality,source,created_at,finished_at)
 SELECT COALESCE(a.request_id,'audit:'||a.id),a.id,a.task_id,a.conversation_id,(s.metadata->>'node_id')::bigint,s.main_seg,a.runtime_id,s.metadata->>'turn_id',COALESCE(a.runtime_id,s.metadata->>'turn_id','audit:'||a.id),s.worker,a.role,a.purpose,a.profile_id,a.model,a.status,a.usage,
 CASE WHEN a.status='running' OR COALESCE((a.usage->>'unavailable')::boolean,false) THEN 'unknown'
 WHEN a.usage ?& ARRAY['input','output','cacheRead','cacheWrite'] AND COALESCE((a.usage->>'totalTokens')::numeric,0)>0 THEN 'complete'
 WHEN a.usage ?| ARRAY['input','output','cacheRead','cacheWrite'] THEN 'partial' ELSE 'unknown' END,'request_audit',a.created_at,a.finished_at
 FROM llm_request_attempts a LEFT JOIN LATERAL (
  SELECT x.metadata||jsonb_build_object('node_id',x.node_id) metadata,x.main_seg,x.worker FROM activity x
   WHERE x.metadata->>'runtime_id'=a.runtime_id AND x.metadata->>'event_type'='turn_start' LIMIT 1
 ) s ON true ON CONFLICT(request_id) DO NOTHING`);
 for(const conversation of [false,true]){
  const table=conversation?'conversation_activities':'activity';
  await db.query(`INSERT INTO llm_usage_ledger(request_id,task_id,conversation_id,intent_id,main_seg,runtime_id,turn_id,scope_key,worker_name,role,model,status,usage,quality,input_semantics,source,created_at,finished_at)
   SELECT CASE WHEN a.kind='result' THEN 'legacy:' ELSE 'native:' END||'${conversation?'conversation':'task'}:'||${conversation?'a.conversation_id':'COALESCE(t.id,a.exploration_id)'}||':'||CASE WHEN a.kind='result' THEN a.id::text ELSE a.metadata->>'stream_id' END,
    t.id,${conversation?'a.conversation_id':'NULL::bigint'},${conversation?'NULL::bigint':'a.node_id'},${conversation?'NULL::int':'a.main_seg'},s.metadata->>'runtime_id',a.metadata->>'turn_id',COALESCE(s.metadata->>'runtime_id',a.metadata->>'turn_id','legacy:${table}:'||a.id),a.worker,
    COALESCE(s.metadata->>'role',CASE WHEN a.worker='main' THEN 'mainagent' WHEN a.worker LIKE 'work#%' THEN 'worker' ELSE a.worker END,'unknown'),
    COALESCE(a.metadata->'response'->>'model','未记录模型'),'completed',
    CASE WHEN a.kind='result' THEN jsonb_build_object('input',a.input_tokens,'output',COALESCE(a.output_tokens,0),'cacheRead',COALESCE(a.cache_read_tokens,0),'cacheWrite',COALESCE(a.cache_write_tokens,0)) ELSE a.metadata->'response'->'usage' END,
    CASE WHEN a.kind='result' AND s.metadata->>'runtime_id' IS NULL THEN 'legacy_unknown' ELSE 'complete' END,
    CASE WHEN a.kind='result' AND s.metadata->>'runtime_id' IS NULL THEN 'unknown' ELSE 'exclusive_cache' END,
    CASE WHEN a.kind='result' THEN 'legacy_results' ELSE 'native_response' END,a.created_at,a.created_at
   FROM ${table} a ${conversation?'JOIN conversations c ON c.id=a.conversation_id LEFT JOIN tasks t ON t.id=c.task_id':'LEFT JOIN tasks t ON t.exploration_id=a.exploration_id'}
   LEFT JOIN LATERAL (SELECT x.metadata FROM ${table} x WHERE x.${conversation?'conversation_id':'exploration_id'}=a.${conversation?'conversation_id':'exploration_id'}
    AND x.metadata->>'turn_id'=a.metadata->>'turn_id' AND x.metadata->>'event_type'='turn_start' AND x.created_at<=a.created_at ORDER BY x.id DESC LIMIT 1) s ON true
   WHERE a.kind='result' AND a.input_tokens IS NOT NULL OR (a.metadata ? 'response' AND a.metadata ? 'stream_id' AND COALESCE((a.metadata->'response'->'usage'->>'totalTokens')::numeric,0)>0)
   ON CONFLICT(request_id) DO NOTHING`);
 }
}

/** Priority is per execution, never per task. Ambiguous overlaps remain explicitly visible. */
const USAGE_DOMAIN="COALESCE('conversation:'||conversation_id,'task:'||task_id,'platform')";
const USAGE_TOKEN_COLUMNS=`GREATEST(0,COALESCE((usage->>'input')::bigint,0)) i,
 GREATEST(0,COALESCE((usage->>'output')::bigint,0)) o,
 GREATEST(0,COALESCE((usage->>'cacheRead')::bigint,0)) cr,
 GREATEST(0,COALESCE((usage->>'cacheWrite')::bigint,0)) cw`;
const USAGE_RESOLUTION_CTE=`physical AS MATERIALIZED (
 SELECT request_id,domain_key,scope_key,role,created_at FROM ledger WHERE source IN ('provider','request_audit')
), scope_counts AS MATERIALIZED (
 SELECT domain_key,scope_key,count(*) FILTER(WHERE source IN ('provider','request_audit')) physicals,
  count(*) FILTER(WHERE source='native_response') natives,count(*) FILTER(WHERE source='legacy_results') legacies
 FROM ledger GROUP BY domain_key,scope_key
), legacy_intervals AS MATERIALIZED (
 SELECT request_id,domain_key,scope_key,role,main_seg,runtime_id,turn_id,created_at,COALESCE(lag(created_at) OVER(PARTITION BY domain_key,role,main_seg ORDER BY created_at,request_id),'-infinity'::timestamptz) previous_end
 FROM ledger WHERE source='legacy_results'
), legacy_physical_overlap AS MATERIALIZED (
 SELECT DISTINCT l.request_id,p.domain_key,p.scope_key FROM legacy_intervals l JOIN physical p
 ON p.domain_key=l.domain_key AND p.role=l.role AND p.created_at<=l.created_at AND p.created_at>l.previous_end
 WHERE l.runtime_id IS NULL AND l.turn_id IS NULL
), legacy_coverage AS MATERIALIZED (
 SELECT l.request_id,(s.physicals>0 OR o.request_id IS NOT NULL) covered
 FROM legacy_intervals l JOIN scope_counts s USING(domain_key,scope_key)
 LEFT JOIN (SELECT DISTINCT request_id FROM legacy_physical_overlap) o USING(request_id)
), ambiguous_scopes AS MATERIALIZED (
 SELECT DISTINCT domain_key,scope_key FROM legacy_physical_overlap
), canonical_keys AS (
 SELECT l.request_id, (s.natives>s.physicals OR a.scope_key IS NOT NULL) history_gap FROM physical l
 JOIN scope_counts s USING(domain_key,scope_key) LEFT JOIN ambiguous_scopes a USING(domain_key,scope_key)
 UNION ALL
 SELECT l.request_id,false history_gap FROM ledger l JOIN legacy_coverage c USING(request_id) WHERE l.source='legacy_results' AND NOT c.covered
 UNION ALL
 SELECT l.request_id,false history_gap FROM ledger l JOIN scope_counts s USING(domain_key,scope_key)
 WHERE l.source='native_response' AND s.physicals=0 AND s.legacies=0
), canonical AS (
 SELECT l.*,k.history_gap FROM ledger l JOIN canonical_keys k USING(request_id)
), measured AS (
 SELECT *,${USAGE_TOKEN_COLUMNS} FROM canonical
)`;

export const CANONICAL_USAGE_CTE=`ledger AS NOT MATERIALIZED (
 SELECT *,${USAGE_DOMAIN} domain_key FROM llm_usage_ledger /* usage_scope */
), ${USAGE_RESOLUTION_CTE}`;

/** Select executions, not individual receipts. Provider/native priority needs all
 * receipts in each selected domain + scope; ambiguous legacy intervals also need
 * every legacy boundary for the selected physical requests' domain + role.
 * Apply the selection again AFTER canonicalization. SQL predicates here are
 * host-authored, parameterized fragments, never user-provided SQL. */
export function selectedUsageCTE(identityWhere:string,selectionWhere:string){
 return `usage_keys AS MATERIALIZED (
  SELECT DISTINCT ${USAGE_DOMAIN} domain_key,scope_key FROM llm_usage_ledger
  WHERE (${identityWhere}) AND (${selectionWhere})
 ), selected_usage AS MATERIALIZED (
  SELECT l.*,${USAGE_DOMAIN} domain_key FROM llm_usage_ledger l
  WHERE (${identityWhere}) AND EXISTS(SELECT 1 FROM usage_keys k WHERE k.scope_key=l.scope_key AND k.domain_key=${USAGE_DOMAIN})
 ), legacy_roles AS MATERIALIZED (
  SELECT DISTINCT domain_key,role FROM selected_usage WHERE source IN ('provider','request_audit')
 ), ledger AS MATERIALIZED (
  SELECT * FROM selected_usage
  UNION ALL
  SELECT l.*,${USAGE_DOMAIN} domain_key FROM llm_usage_ledger l
  WHERE (${identityWhere}) AND source='legacy_results'
   AND EXISTS(SELECT 1 FROM legacy_roles r WHERE r.domain_key=${USAGE_DOMAIN} AND r.role=l.role)
   AND NOT EXISTS(SELECT 1 FROM usage_keys k WHERE k.domain_key=${USAGE_DOMAIN} AND k.scope_key=l.scope_key)
 ), ${USAGE_RESOLUTION_CTE}`;
}

const TOTAL_INPUT_SQL=`CASE WHEN usage->>'_input_total_known'='true' THEN (usage->>'inputTotal')::bigint
 ELSE i+CASE WHEN input_semantics='exclusive_cache' THEN cr+cw ELSE 0 END END`;
const KNOWN_CACHE_SQL=`input_semantics='exclusive_cache' AND
 (quality IN ('complete','not_sent') OR COALESCE(usage->>'_input_total_known'='true' AND usage->>'_cache_read_known'='true',false))`;
// Both sums cover exactly the same requests. Unknown or unpaired counts may
// still appear in usage totals but cannot enter either side of the hit rate.
const CACHE_SAMPLE_FILTER=`${KNOWN_CACHE_SQL} AND cr<=(${TOTAL_INPUT_SQL})`;
export const MEASURED_CACHE_READ_SQL=`COALESCE(sum(cr) FILTER(WHERE ${CACHE_SAMPLE_FILTER}),0)`;
const CACHE_SAMPLE_SQL=`COALESCE(sum(${TOTAL_INPUT_SQL}) FILTER(WHERE ${CACHE_SAMPLE_FILTER}),0) cache_measured_input_tokens,
 ${MEASURED_CACHE_READ_SQL} cache_measured_read_tokens`;

export const USAGE_SUM_SQL=`count(DISTINCT task_id) tasks,count(*) FILTER(WHERE source<>'legacy_results') calls,
 COALESCE(sum(${TOTAL_INPUT_SQL}),0) input_tokens,
 COALESCE(sum(i) FILTER(WHERE input_semantics='exclusive_cache'),0) uncached_input_tokens,COALESCE(sum(o),0) output_tokens,
 COALESCE(sum(cr),0) cache_read_tokens,COALESCE(sum(cw),0) cache_write_tokens,
 count(*) FILTER(WHERE source<>'legacy_results' AND quality NOT IN ('complete','not_sent')) unknown_usage_calls,
 count(*) FILTER(WHERE history_gap) history_gap_requests,
 count(*) FILTER(WHERE source NOT IN ('provider','request_audit')) time_unknown_records,
 count(*) FILTER(WHERE source='legacy_results') legacy_records,
 count(*) FILTER(WHERE status='running') pending_calls,
 count(*) FILTER(WHERE status IN ('failed','aborted')) failed_calls,
 count(*) FILTER(WHERE purpose='compaction') compaction_calls,
 bool_and(quality IN ('complete','not_sent') AND NOT history_gap) usage_complete,
 bool_and(source<>'legacy_results') calls_complete,
 bool_and((${CACHE_SAMPLE_FILTER}) IS TRUE AND NOT history_gap) input_complete`;

export function usageDTO(row:Record<string,unknown>={}){
 const keys=['calls','input_tokens','uncached_input_tokens','output_tokens','cache_read_tokens','cache_write_tokens','cache_measured_input_tokens','cache_measured_read_tokens','unknown_usage_calls','legacy_records','pending_calls','failed_calls','compaction_calls','history_gap_requests','tasks','time_unknown_records'] as const;
 const counts=Object.fromEntries(keys.map(k=>[k,Number(row[k]??0)])) as Record<typeof keys[number],number>;
 return {...counts,version:USAGE_VERSION,input_semantics:row.input_complete===false?'unknown':'inclusive_cache',
   usage_complete:row.usage_complete!==false,calls_complete:row.calls_complete!==false,input_complete:row.input_complete!==false,source:'usage_ledger'};
}

/** Matched physical request audit rows, including attempts without stored HTTP bodies. */
export async function aggregateRecordedRequestUsage(db:Database,filter:string,args:unknown[]){
 const result=await db.query(`WITH measured AS (
  SELECT a.task_id,a.status,a.purpose,'request_audit' AS source,
   COALESCE(l.quality,'unknown') AS quality,COALESCE(l.input_semantics,'unknown') AS input_semantics,
   COALESCE(l.usage,'{}'::jsonb) AS usage,false AS history_gap
  FROM llm_request_attempts a LEFT JOIN llm_usage_ledger l ON l.audit_id=a.id${filter}
 ), totals AS (
  SELECT *,${USAGE_TOKEN_COLUMNS} FROM measured WHERE quality<>'not_sent'
 )
 SELECT ${USAGE_SUM_SQL}, ${CACHE_SAMPLE_SQL},
  (SELECT count(*) FROM measured WHERE quality='not_sent') AS not_sent_attempts,
  count(*) FILTER(WHERE usage->>'_stop_reason'='length') AS length_stops
 FROM totals`,args);
 const row=result.rows[0], totals=usageDTO(row);
 const rate=totals.usage_complete&&totals.input_complete&&totals.cache_measured_input_tokens>0
  ? totals.cache_measured_read_tokens/totals.cache_measured_input_tokens : null;
 return {...totals,cache_hit_rate:rate,not_sent_attempts:Number(row?.not_sent_attempts??0),length_stops:Number(row?.length_stops??0)};
}

const USAGE_GROUP_COLUMNS=`CASE WHEN count(DISTINCT model)=1 THEN max(model) END model,array_agg(DISTINCT model) models,CASE WHEN count(DISTINCT COALESCE(profile_id::text,'unknown'))=1 THEN max(profile_name) END profile_name,CASE WHEN count(DISTINCT COALESCE(profile_id::text,'unknown'))=1 THEN max(profile_id) END profile_id,array_agg(DISTINCT profile_id) profile_ids,CASE WHEN count(DISTINCT COALESCE(task_id::text,'unknown'))=1 THEN max(task_id) END task_id,CASE WHEN count(DISTINCT role)=1 THEN max(role) END role,min(to_char(created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD')) date, min(created_at) created_at`;

export async function aggregateUsage(db:Database,scope:UsageScope&{days?:number;since?:string;until?:string;timeKnown?:boolean}={},group?:'model'|'profile'|'day'|'profile_day'|'worker'|'session'|'conversation'|'role'|'task'|'turn'):Promise<Array<Record<string,any>&ReturnType<typeof usageDTO>>>{
 const params:unknown[]=[];const where:string[]=[];
 for(const [key,col] of [['taskID','task_id'],['conversationID','conversation_id'],['runtimeID','runtime_id'],['turnID','turn_id'],['intentID','intent_id'],['mainSegment','main_seg']] as const)
  if(scope[key]!==undefined){params.push(scope[key]);where.push(`${col}=$${params.length}`);}
 if(scope.taskIDs!==undefined){params.push(scope.taskIDs);where.push(`task_id=ANY($${params.length}::bigint[])`);}
 if(scope.roles){params.push(scope.roles);where.push(`role=ANY($${params.length}::text[])`);}
 if(scope.taskOnly)where.push('conversation_id IS NULL');
 const identityWhere=where.join(' AND ');
 let cte=CANONICAL_USAGE_CTE.replace('/* usage_scope */',identityWhere?'WHERE '+identityWhere:'');
 if(scope.turnIDs!==undefined){
  params.push(scope.turnIDs);const selected=`turn_id=ANY($${params.length}::text[])`;
  cte=selectedUsageCTE(identityWhere||'TRUE',selected);where.push(selected);
 }
 if(scope.days!==undefined){params.push(scope.days);where.push(`created_at>=((now() AT TIME ZONE 'Asia/Shanghai')::date-($${params.length}::int-1)) AT TIME ZONE 'Asia/Shanghai'`);}
 for(const [key,operator] of [['since','>='],['until','<']] as const)if(scope[key]){params.push(scope[key]);where.push(`created_at${operator}$${params.length}::timestamptz`);}
 if(scope.timeKnown!==undefined)where.push(scope.timeKnown?"source IN ('provider','request_audit')":"source NOT IN ('provider','request_audit')");
 if(group==='day'||group==='profile_day')where.push("source IN ('provider','request_audit')");
 const expression={model:'model',profile:"COALESCE(profile_id::text,'unknown')",day:"to_char(created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD')",
  profile_day:"COALESCE(profile_id::text,'unknown')||':'||to_char(created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD')",
  worker:"CASE WHEN role='worker' THEN COALESCE(worker_name,'intent:'||intent_id,'worker') ELSE role END",
  session:"CASE WHEN conversation_id IS NOT NULL THEN 'conversation:'||conversation_id WHEN intent_id IS NOT NULL THEN 'intent:'||intent_id WHEN role='mainagent' THEN 'main:'||COALESCE(main_seg,0) WHEN role IN ('planner','goals') THEN 'plan' ELSE role END",
  conversation:'conversation_id::text',role:'role',task:'task_id::text',turn:'turn_id'};
 if(group==='conversation')where.push('conversation_id IS NOT NULL');
 if(group==='task')where.push('task_id IS NOT NULL');
 const rows=(await db.query(`WITH ${cte} SELECT ${group?`${expression[group]} bucket, ${USAGE_GROUP_COLUMNS},`:''}${USAGE_SUM_SQL}, ${CACHE_SAMPLE_SQL}
  FROM measured ${where.length?'WHERE '+where.join(' AND '):''} ${group?'GROUP BY 1 ORDER BY 1':''}`,params)).rows;
 return rows.map(r=>({...r,...usageDTO(r)}));
}

type UsageRow=Awaited<ReturnType<typeof aggregateUsage>>[number];

/** Resolve provider/native/legacy precedence once for the entire dashboard.
 * All panels share one PostgreSQL snapshot, including uncertain history. */
export async function dashboardUsage(db:Database,days:number){
 const totals=`${USAGE_SUM_SQL},${CACHE_SAMPLE_SQL}`.replaceAll(CACHE_SAMPLE_FILTER,"cache_known").replaceAll(TOTAL_INPUT_SQL,"total_input");
 const groupColumns=USAGE_GROUP_COLUMNS.replace('max(profile_id) END','max(profile_id)::text END')
  .replace('array_agg(DISTINCT profile_id)','array_agg(DISTINCT profile_id::text)')
  .replace('max(task_id) END','max(task_id)::text END');
 const rows=(await db.query(`WITH ${CANONICAL_USAGE_CTE}, dashboard_values AS MATERIALIZED (
   SELECT task_id,source,model,profile_id,profile_name,role,created_at,quality,status,purpose,history_gap,input_semantics,
    i,o,cr,cw,${TOTAL_INPUT_SQL} total_input,(${CACHE_SAMPLE_FILTER}) cache_known FROM measured
  )
  SELECT 'total' section,to_jsonb(x) payload FROM (SELECT ${totals} FROM dashboard_values) x
  UNION ALL SELECT 'profile',to_jsonb(x) FROM (
   SELECT COALESCE(profile_id::text,'unknown') bucket,${groupColumns},${totals} FROM dashboard_values GROUP BY 1
  ) x
  UNION ALL SELECT 'daily',to_jsonb(x) FROM (
   SELECT COALESCE(profile_id::text,'unknown')||':'||to_char(created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') bucket,
    ${groupColumns},${totals} FROM dashboard_values
   WHERE source IN ('provider','request_audit') AND created_at>=((now() AT TIME ZONE 'Asia/Shanghai')::date-($1::int-1)) AT TIME ZONE 'Asia/Shanghai' GROUP BY 1
  ) x
  UNION ALL SELECT 'undated',to_jsonb(x) FROM (SELECT ${totals} FROM dashboard_values WHERE source NOT IN ('provider','request_audit')) x
  UNION ALL SELECT 'history',to_jsonb(x) FROM (
   SELECT l.request_id,l.task_id::text task_id,l.conversation_id::text conversation_id,l.role,l.source,l.usage,l.input_semantics,l.created_at
   FROM ledger l LEFT JOIN legacy_coverage c USING(request_id) JOIN scope_counts s USING(domain_key,scope_key)
   WHERE l.source='legacy_results' AND c.covered AND l.runtime_id IS NULL AND l.turn_id IS NULL
    OR l.source='native_response' AND s.physicals>0 AND s.natives>s.physicals
  ) x`,[days])).rows;
 const sections=(section:string)=>rows.filter(r=>r.section===section).map(r=>{
  const p=r.payload as Record<string,any>;
  return {...p,...(p.created_at?{created_at:new Date(p.created_at).toISOString()}:{}),...usageDTO(p)} as Record<string,any>&ReturnType<typeof usageDTO>;
 }).sort((a,b)=>String(a.bucket??'').localeCompare(String(b.bucket??''),'en'));
 const total=sections('total')[0]!;
 const history=rows.filter(r=>r.section==='history').map(r=>r.payload as Record<string,any>)
  .sort((a,b)=>new Date(a.created_at).getTime()-new Date(b.created_at).getTime()||String(a.request_id).localeCompare(String(b.request_id)))
  .map(r=>({...r,created_at:new Date(r.created_at).toISOString(),reason:'历史覆盖或重叠范围未核定；未计入请求汇总',usage:undefined,
   input_tokens:Number(r.usage?.input??0),output_tokens:Number(r.usage?.output??0),cache_read_tokens:Number(r.usage?.cacheRead??0)}));
 return {version:USAGE_VERSION,timezone:'Asia/Shanghai',total_scope:'retained_all_time',daily_days:days,
  daily_complete:total.time_unknown_records===0,unassigned_time:sections('undated')[0],total,
  by_profile:sections('profile'),daily:sections('daily'),unverified_history:history};
}
const taskListUsageCaches=new WeakMap<object,{
 rows:Map<number,{version:string;row?:UsageRow}>;
 pending:Map<string,Promise<void>>;
}>();

/** The ledger and visibility triggers bump this version for every affected task. */
export async function taskListUsage(db:Database,taskIDs:number[]):Promise<Map<number,UsageRow>>{
 const ids=[...new Set(taskIDs)];
 if(!ids.length)return new Map();
 let cache=taskListUsageCaches.get(db.pool);
 if(!cache){cache={rows:new Map(),pending:new Map()};taskListUsageCaches.set(db.pool,cache);}
 const taskListUsageCache=cache.rows,taskListUsagePending=cache.pending;
 const versions=(await db.query<{scope_id:string;version:string}>(
  "SELECT scope_id,version FROM stream_usage_versions WHERE scope='task' AND scope_id=ANY($1::bigint[])",[ids])).rows;
 const current=new Map(versions.map(row=>[Number(row.scope_id),String(row.version)]));
 const stale=ids.filter(id=>taskListUsageCache.get(id)?.version!==(current.get(id)??'0'));
 if(stale.length){
  const key=stale.map(id=>`${id}:${current.get(id)??'0'}`).sort().join(',');
  let pending=taskListUsagePending.get(key);
  if(!pending){
   pending=(async()=>{
    const rows=await aggregateUsage(db,{taskIDs:stale},'task');
    const byID=new Map(rows.map(row=>[Number(row.bucket),row]));
    for(const id of stale){
     const version=current.get(id)??'0';
     if(BigInt(taskListUsageCache.get(id)?.version??'0')>BigInt(version))continue;
     taskListUsageCache.delete(id);
     taskListUsageCache.set(id,{version,row:byID.get(id)});
    }
    while(taskListUsageCache.size>512)taskListUsageCache.delete(taskListUsageCache.keys().next().value!);
   })();
   taskListUsagePending.set(key,pending);
   void pending.finally(()=>{if(taskListUsagePending.get(key)===pending)taskListUsagePending.delete(key);}).catch(()=>{});
  }
  await pending;
 }
 return new Map(ids.flatMap(id=>{
  const row=taskListUsageCache.get(id)?.row;
  return row?[[id,row] as const]:[];
 }));
}

/** Uncertain old totals are disclosed separately, never added on top of requests. */
export async function unverifiedUsageHistory(db:Database,scope:UsageScope={}){
 const rows=(await db.query(`WITH ${CANONICAL_USAGE_CTE} SELECT l.request_id,l.task_id,l.conversation_id,l.role,l.source,l.usage,l.input_semantics,l.created_at
  FROM ledger l LEFT JOIN legacy_coverage c USING(request_id) JOIN scope_counts s USING(domain_key,scope_key)
  WHERE ($1::bigint IS NULL OR l.task_id=$1) AND ($2::bigint IS NULL OR l.conversation_id=$2)
   AND (l.source='legacy_results' AND c.covered AND l.runtime_id IS NULL AND l.turn_id IS NULL
      OR l.source='native_response' AND s.physicals>0 AND s.natives>s.physicals)
 ORDER BY l.created_at,l.request_id`,[scope.taskID??null,scope.conversationID??null])).rows;
 return rows.map(r=>({...r,reason:'历史覆盖或重叠范围未核定；未计入请求汇总',usage:undefined,input_tokens:Number((r.usage as any)?.input??0),output_tokens:Number((r.usage as any)?.output??0),cache_read_tokens:Number((r.usage as any)?.cacheRead??0)}));
}
