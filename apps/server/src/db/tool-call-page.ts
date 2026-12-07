import type {Database} from './index.js';

export type ToolCallQuery={query:string;type:string;status:string;limit:number;snapshot:number;before:number};
/** All SQL fragments are server-owned. User values must be bound in params. */
export type ToolCallScope={table:'activity'|'conversation_activities';where:string;params:unknown[];identity:string;active:string;sourceTaskID?:number;inherited?:boolean};

export async function readToolCallPage(db:Database,scope:ToolCallScope,query:ToolCallQuery){
 const {type,status,limit,before}=query;
 const values:unknown[]=[...scope.params];
 const param=(value:unknown)=>{values.push(value);return '$'+values.length;};
 const snapshot=query.snapshot||Number((await db.query(`SELECT COALESCE(max(id),0) id FROM ${scope.table} WHERE ${scope.where}`,scope.params)).rows[0]!.id);
 const snap=param(snapshot),needle=param(query.query),typeParam=param(type),statusParam=param(status),beforeParam=param(before),limitParam=param(limit+1);
 // The same identity as the usage projection keeps native replay duplicates together,
 // but separates reused provider call IDs across turns and runtimes.
 const result=await db.query(`WITH events AS (
  SELECT a.*,${scope.identity} identity,(${scope.active}) active
  FROM ${scope.table} a WHERE ${scope.where} AND id<=${snap} AND kind IN ('tool_use','tool_result')
 ), calls AS (
  SELECT min(id) id,COALESCE(tool,'') name,min(id) FILTER(WHERE kind='tool_use') use_id,
   max(id) FILTER(WHERE kind='tool_result') result_id,min(created_at) created_at,
   bool_or(is_error AND kind='tool_result') failed,
   bool_or(${needle}='' OR strpos(lower(COALESCE(tool,'')||E'\\n'||COALESCE(detail,'')||E'\\n'||COALESCE(summary,'')),lower(${needle}))>0) matches,
   bool_or(active) active
  FROM events GROUP BY tool,identity
 ), classified AS (
  SELECT c.*,CASE WHEN c.failed THEN 'failed' WHEN result_id IS NOT NULL AND use_id IS NOT NULL THEN 'success'
    WHEN use_id IS NOT NULL AND active THEN 'running' ELSE 'missing' END status,
   CASE WHEN t.system OR c.name IN ('bash','read','write','edit','grep','find','ls') THEN 'builtin'
    WHEN t.kind='mcp' OR starts_with(c.name,'mcp__') THEN 'mcp' WHEN t.system=false THEN 'custom' ELSE 'unknown' END type
  FROM calls c LEFT JOIN tools t ON t.key=c.name
 ) SELECT c.id,c.name,c.use_id,c.result_id,c.created_at,c.status,c.type,
   left(COALESCE(u.tool_use_id,r.tool_use_id,''),256) tool_use_id,
   left(COALESCE(u.detail,u.summary,r.detail,r.summary,''),300) preview
 FROM classified c LEFT JOIN ${scope.table} u ON u.id=c.use_id
 LEFT JOIN ${scope.table} r ON r.id=c.result_id
 WHERE c.matches AND (${typeParam}='' OR c.type=${typeParam}) AND (${statusParam}='' OR c.status=${statusParam}) AND (${beforeParam}::bigint=0 OR c.id<${beforeParam})
 ORDER BY c.id DESC LIMIT ${limitParam}`,values);
 const items=result.rows.slice(0,limit).map(row=>({...row,id:Number(row.id),use_id:row.use_id==null?null:Number(row.use_id),result_id:row.result_id==null?null:Number(row.result_id)}));
 const has_more=result.rows.length>limit;
 return {items,has_more,next_cursor:has_more?`${snapshot}:${items.at(-1)!.id}`:'',snapshot_cursor:snapshot,read_only:scope.inherited??false,...(scope.sourceTaskID?{source_task_id:scope.sourceTaskID}:{})};
}

