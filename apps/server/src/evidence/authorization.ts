import type {Database} from '../db/index.js';

export type EvidenceOwner={task_id:unknown;intent_id:unknown;url:unknown};
/** Authorization comes from the immutable snapshot, never its removable inbox entry. */
export async function authorizeEvidence(db:Database,owner:EvidenceOwner,taskID?:number){
 const ownerID=Number(owner.task_id);
 if(!ownerID||(taskID!==undefined&&ownerID!==taskID))throw Object.assign(new Error('证据不属于当前任务'),{statusCode:403});
 const visible=await db.query('SELECT 1 FROM tasks t WHERE t.id=$1 AND t.deleted_at IS NULL AND ($2::bigint IS NULL OR exploration_node_readable(t.exploration_id,$2))',[ownerID,owner.intent_id??null]);
 if(!visible.rowCount)throw Object.assign(new Error('证据来源任务或意图已不可用'),{statusCode:403});
}

export async function authorizedEvidenceIDs(db:Database,rows:Array<EvidenceOwner&{id:unknown}>){
 // URL validity is unchanged, but permission depends only on the owner pair,
 // not on each URL origin. Resolve all distinct owners in one database read.
 const owners=new Map<string,{task_id:string;intent_id:string|null}>();
 const candidates:Array<{id:string;key:string}>=[];
 for(const row of rows){
  if(!URL.canParse(String(row.url)))continue;
  if(!Number(row.task_id))continue;
  const owner={task_id:String(row.task_id),intent_id:row.intent_id==null?null:String(row.intent_id)};
  const key=JSON.stringify(owner);owners.set(key,owner);candidates.push({id:String(row.id),key});
 }
 if(!owners.size)return [];
 const allowed=new Set<string>();
 const entries=[...owners];
 // Bound parameter size for full-history searches; no per-row network round trips.
 for(let i=0;i<entries.length;i+=1000){
  const batch=entries.slice(i,i+1000);
  const result=await db.query(`SELECT o.key FROM jsonb_to_recordset($1::jsonb) o(key text,task_id bigint,intent_id bigint)
   JOIN tasks t ON t.id=o.task_id AND t.deleted_at IS NULL
   WHERE o.intent_id IS NULL OR exploration_node_readable(t.exploration_id,o.intent_id)`,
   [JSON.stringify(batch.map(([key,owner])=>({key,...owner})))]);
  for(const row of result.rows)allowed.add(String(row.key));
 }
 return candidates.filter(row=>allowed.has(row.key)).map(row=>row.id);
}
