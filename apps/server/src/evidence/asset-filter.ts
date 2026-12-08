import type {Database} from '../db/index.js';

/** Match captured URLs, not tool text or a broad multi-asset intent mandate. */
export async function trafficAssetTargets(db:Database,taskID:number,ids:number[]){
 if(ids.some(id=>!Number.isSafeInteger(id)||id<=0))throw new Error('asset_id 必须是正整数');
 if(!ids.length)return [];
 const rows=(await db.query(`SELECT a.type,a.url,a.method,a.domain,a.ip,a.port FROM assets a
  WHERE a.id=ANY($2::bigint[]) AND EXISTS(SELECT 1 FROM task_asset_links l JOIN tasks t ON t.id=l.task_id
   WHERE l.asset_id=a.id AND t.deleted_at IS NULL AND (t.id=$1 OR t.id IN(SELECT source_task_id FROM task_relations WHERE task_id=$1)))`,[taskID,ids])).rows;
 return rows.flatMap(row=>{
  if(row.url){try{
   const u=new URL(row.url);if(!['http:','https:'].includes(u.protocol))return [];
   return [{kind:row.type==='endpoint'?'endpoint':'origin',value:row.type==='endpoint'?u.origin+u.pathname:u.origin,method:row.type==='endpoint'?String(row.method??'').toUpperCase():''}];
  }catch{return [];}}
  const host=String(row.domain||row.ip||'').toLowerCase();
  const value=host.includes(':')&&!host.startsWith('[')?`[${host}]`:host;
  return host?[{kind:row.type==='service'&&row.port?'authority':'host',value:row.type==='service'&&row.port?`${value}:${row.port}`:value,method:''}]:[];
 });
}
export function trafficAssetPredicate(alias:string,parameter:string){
 return `(${parameter}::jsonb IS NULL OR EXISTS(SELECT 1 FROM jsonb_to_recordset(${parameter}::jsonb) a(kind text,value text,method text) WHERE
  (a.kind='endpoint' AND split_part(split_part(${alias}.url,'?',1),'#',1)=a.value AND (a.method='' OR upper(${alias}.method)=a.method)) OR
  (a.kind='origin' AND (${alias}.url=a.value OR starts_with(${alias}.url,a.value||'/'))) OR
  (a.kind='authority' AND (regexp_replace(lower(split_part(${alias}.url,'/',3)),'^.*@','')=a.value
   OR split_part(lower(${alias}.url),'://',1)='http' AND regexp_replace(lower(split_part(${alias}.url,'/',3)),'^.*@','')||':80'=a.value
   OR split_part(lower(${alias}.url),'://',1)='https' AND regexp_replace(lower(split_part(${alias}.url,'/',3)),'^.*@','')||':443'=a.value)) OR
  (a.kind='host' AND regexp_replace(regexp_replace(lower(split_part(${alias}.url,'/',3)),'^.*@',''),':\\d+$','')=a.value)))`;
}
