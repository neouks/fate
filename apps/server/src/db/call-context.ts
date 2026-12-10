import type {Database} from './index.js';

/** Resolve current display names for one result page, never store them in model history. */
export async function withCallContextNames<T extends {task_id?: unknown;conversation_id?: unknown}>(db:Database,rows:T[]){
 if(!rows.length)return [];
 const id=(value:unknown)=>{const n=Number(value);return Number.isSafeInteger(n)&&n>0?n:null;};
 const keys=rows.map((row,ordinal)=>({ordinal,task_id:id(row.task_id),conversation_id:id(row.conversation_id)}));
 if(keys.every(key=>key.task_id===null&&key.conversation_id===null))return rows.map(row=>({...row,task_name:null,conversation_title:null}));
 const names=await db.query<{ordinal:number;task_name:string|null;conversation_title:string|null}>(`
 SELECT k.ordinal,t.name AS task_name,c.title AS conversation_title
 FROM jsonb_to_recordset($1::jsonb) AS k(ordinal int,task_id bigint,conversation_id bigint)
 LEFT JOIN conversations c ON c.id=k.conversation_id
  AND (c.task_id IS NULL OR EXISTS(SELECT 1 FROM tasks ct WHERE ct.id=c.task_id AND ct.deleted_at IS NULL AND ct.archived_at IS NULL))
  AND NOT EXISTS(SELECT 1 FROM finding_retests r WHERE r.conversation_id=c.id AND NOT finding_readable(r.finding_id))
 LEFT JOIN tasks t ON t.id=COALESCE(k.task_id,c.task_id) AND t.deleted_at IS NULL AND t.archived_at IS NULL`,[JSON.stringify(keys)]);
 const byOrdinal=new Map(names.rows.map(row=>[row.ordinal,row]));
 return rows.map((row,ordinal)=>({...row,task_name:byOrdinal.get(ordinal)?.task_name??null,conversation_title:byOrdinal.get(ordinal)?.conversation_title??null}));
}
