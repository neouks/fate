import type {Database} from './index.js';

export type ScopedAsset={id:string|number;type:string;url?:string|null;method?:string|null;domain?:string|null;ip?:string|null;port?:number|null};

function canonicalHost(value:string):string|undefined{
 try{
  const host=value.trim();
  const u=new URL(`http://${host.includes(':')&&!host.startsWith('[')?`[${host}]`:host}`);
  if(u.username||u.password||u.port||u.pathname!=='/'||u.search||u.hash)return;
  return u.hostname.toLowerCase().replace(/\.$/,'');
 }catch{return;}
}

/** URL identity is authoritative; DNS/IP aliases do not establish ownership. */
export function assetIdentity(a:ScopedAsset){
 if(['root_domain','subdomain','ip'].includes(a.type))return {host:canonicalHost(a.domain||a.ip||'')};
 if(!['service','endpoint'].includes(a.type))return {};
 if(a.url){
  try{
   const u=new URL(a.url);
   if(!['http:','https:'].includes(u.protocol))return {};
   const host=u.hostname.toLowerCase().replace(/\.$/,'');
   const port=Number(u.port||(u.protocol==='https:'?443:80));
   u.hostname=host;u.username='';u.password='';
   return {host,port,origin:u.origin,path:u.origin+u.pathname,method:String(a.method??'').toUpperCase()};
  }catch{return {};}
 }
 if(a.type==='service')return {host:canonicalHost(a.domain||a.ip||''),port:a.port??undefined};
 return {};
}

/** Only the task and its live direct sources may supply roots or descendants. */
export async function visibleScopeAssets(db:Database,taskID:number,ids?:number[]):Promise<ScopedAsset[]>{
 return (await db.query(`SELECT a.id,a.type,a.url,a.method,a.domain,a.ip,a.port FROM assets a
  WHERE ($2::bigint[] IS NULL OR a.id=ANY($2)) AND EXISTS(
   SELECT 1 FROM task_asset_links l JOIN tasks t ON t.id=l.task_id
   WHERE l.asset_id=a.id AND t.deleted_at IS NULL AND
    (t.id=$1 OR t.id IN(SELECT source_task_id FROM task_relations WHERE task_id=$1)))
  ORDER BY a.id`,[taskID,ids??null])).rows as ScopedAsset[];
}

/** Retrieval-only expansion. Never creates anchors or changes tested coverage.
 * A host includes its services/endpoints, a service its own-origin endpoints.
 * Endpoints/apps stay exact; subdomains and same-IP virtual hosts stay separate.
 */
export async function expandAssetScope(db:Database,taskID:number,ids:number[]):Promise<number[]>{
 if(ids.some(id=>!Number.isSafeInteger(id)||id<=0))throw new Error('asset_id 必须是正整数');
 if(!ids.length)return [];
 const roots=await visibleScopeAssets(db,taskID,ids);
 const selected=new Set(roots.map(a=>Number(a.id))),hosts=new Set<string>(),origins=new Set<string>(),authorities=new Set<string>();
 for(const a of roots){
  const k=assetIdentity(a);if(!k.host)continue;
  if(['root_domain','subdomain','ip'].includes(a.type))hosts.add(k.host);
  else if(a.type==='service'){
   if(k.origin)origins.add(k.origin);
   else if(k.port)authorities.add(JSON.stringify([k.host,k.port]));
  }
 }
 if(!hosts.size&&!origins.size&&!authorities.size)return [...selected].sort((a,b)=>a-b);
 for(const a of await visibleScopeAssets(db,taskID)){
  const k=assetIdentity(a);if(!k.host)continue;
  if(hosts.has(k.host)&&['root_domain','subdomain','ip','service','endpoint'].includes(a.type)||
   a.type==='endpoint'&&(k.origin&&origins.has(k.origin)||k.port&&authorities.has(JSON.stringify([k.host,k.port]))))selected.add(Number(a.id));
 }
 return [...selected].sort((a,b)=>a-b);
}

/** Keep internal expansion out of model prompts when a host has many endpoints. */
export function assetScopeSummary(ids:number[]|undefined){
 return {asset_ids:ids?.slice(0,50),...(ids&&ids.length>50?{asset_count:ids.length,asset_ids_truncated:true}:{}),asset_scope:ids===undefined?'task':'self_and_descendants'};
}
