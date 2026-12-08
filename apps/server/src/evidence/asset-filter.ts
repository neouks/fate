import type {Database} from '../db/index.js';
import {assetIdentity,visibleScopeAssets} from '../db/asset-scope.js';

/** Match captured URLs, not tool text or a broad multi-asset intent mandate.
 * Root targets already describe descendants, including unregistered paths.
 */
export async function trafficAssetTargets(db:Database,taskID:number,ids:number[]){
 if(ids.some(id=>!Number.isSafeInteger(id)||id<=0))throw new Error('asset_id 必须是正整数');
 if(!ids.length)return [];
 const targets=(await visibleScopeAssets(db,taskID,ids)).flatMap(row=>{
  const k=assetIdentity(row);
  if(row.type==='endpoint')return k.path?[{kind:'endpoint',value:k.path,method:k.method??''}]:[];
  if(row.type==='service'){
   if(k.origin)return [{kind:'origin',value:k.origin,method:''}];
   return k.host&&k.port?[{kind:'authority',value:`${k.host}:${k.port}`,method:''}]:[];
  }
  return k.host?[{kind:'host',value:k.host,method:''}]:[];
 });
 return [...new Map(targets.map(t=>[JSON.stringify(t),t])).values()];
}
export function trafficAssetPredicate(alias:string,parameter:string){
 // Canonical HTTP authority, while preserving case-sensitive paths. This also
 // handles URLs captured with explicit default ports, credentials or no slash.
 return `(${parameter}::jsonb IS NULL OR EXISTS(
  SELECT 1 FROM jsonb_to_recordset(${parameter}::jsonb) a(kind text,value text,method text)
  CROSS JOIN LATERAL (SELECT lower(split_part(${alias}.url,'://',1)) scheme,
   regexp_replace(lower(split_part(split_part(split_part(split_part(${alias}.url,'://',2),'/',1),'?',1),'#',1)),'^.*@','') authority,
   COALESCE(NULLIF(split_part(split_part(regexp_replace(${alias}.url,'^[a-zA-Z][a-zA-Z0-9+.-]*://[^/?#]+',''),'?',1),'#',1),''),'/') path) raw
  CROSS JOIN LATERAL (SELECT regexp_replace(regexp_replace(raw.authority,':\\d+$',''),'\\.$','') host,
   COALESCE(substring(raw.authority from ':([0-9]+)$'),CASE raw.scheme WHEN 'https' THEN '443' ELSE '80' END) port) target
  CROSS JOIN LATERAL (SELECT raw.scheme||'://'||target.host||CASE
   WHEN raw.scheme='http' AND target.port='80' OR raw.scheme='https' AND target.port='443' THEN '' ELSE ':'||target.port END origin) normalized
  WHERE raw.scheme IN ('http','https') AND (
   (a.kind='endpoint' AND normalized.origin||raw.path=a.value AND (a.method='' OR upper(${alias}.method)=a.method)) OR
   (a.kind='origin' AND normalized.origin=a.value) OR
   (a.kind='authority' AND target.host||':'||target.port=a.value) OR
   (a.kind='host' AND target.host=a.value))))`;
}
