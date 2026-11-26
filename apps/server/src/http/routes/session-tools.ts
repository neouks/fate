import type {Database} from '../../db/index.js';

type Scope = {taskID?:number;conversationID?:number;role:string;intentID?:number;mainSeg?:number};
type RuntimeRow = {id:string;role:string;started_at:Date;finished_at:Date|null;running:boolean;
 effective:{active_tools?:unknown;tools_observed_at?:string;tool_loading?:{deferred?:unknown}}};
const names = (value:unknown):string[] => Array.isArray(value)
 ? [...new Set(value.filter((name):name is string=>typeof name==='string'&&!name.includes('*')))].sort() : [];

/** Report PI's recorded declarations, never infer loaded tools from role permissions. */
export async function sessionTools(db:Database,scope:Scope){
 const params:unknown[]=[scope.conversationID??scope.taskID];
 let filter=scope.conversationID?'conversation_id=$1':'task_id=$1 AND conversation_id IS NULL';
 params.push(scope.role);filter+=' AND role=$2';
 if(!scope.conversationID&&scope.intentID!==undefined){params.push(String(scope.intentID));filter+=" AND effective->'usage_scope'->>'intentID'=$3";}
 else if(!scope.conversationID&&scope.mainSeg!==undefined){params.push(String(scope.mainSeg));filter+=" AND effective->'usage_scope'->>'mainSegment'=$3";}
 const row=(await db.query<RuntimeRow>(`SELECT id,role,started_at,finished_at,effective,
  (finished_at IS NULL AND expires_at>now()) AS running
  FROM runtime_role_configs WHERE ${filter}
  AND COALESCE(effective->>'run_kind','agent')<>'compaction'
  ORDER BY (finished_at IS NULL AND expires_at>now()) DESC,started_at DESC,id DESC LIMIT 1`,params)).rows[0];
 const effective=row?.effective??{};
 const recorded=Array.isArray(effective.active_tools);
 const active=names(effective.active_tools);
 return {role:scope.role,status:!row?'not_started':row.running?'running':'last_run',
  runtime_id:row?.id??null,started_at:row?.started_at??null,finished_at:row?.finished_at??null,
  recorded,active,updated_at:effective.tools_observed_at??null,
  deferred:recorded?names(effective.tool_loading?.deferred).filter(name=>!active.includes(name)):[],
 };
}
