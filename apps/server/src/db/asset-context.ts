import {expandAssetScope} from './asset-scope.js';
import type {Database} from './index.js';
import type {ToolRunContext} from '../tools/context.js';

export const ASSET_CONTEXT_GUIDANCE='资产检索包含自身与下属服务/接口：主机按同一 host，服务按协议与有效端口，接口保持精确；不自动包含子域或同 IP 的其他站点。默认只读取当前推进资产的事实、发现和历史意图；未展示不表示不存在或未测试。context_search 的 asset_id 可指定其他资产，scope="task" 可查询本任务全局或未绑定资产的记录；来源任务配合 task_id。共享依赖仍按已知 node 引用用 context_get 读取。context_assets.binding=intent_context 仅表示来源意图的上下文，不证明该资产受影响或已测试。写回时用 asset_ids 明确实际涉及的资产，先用 insert_assets 登记新资产，不把意图计划范围当成实测范围。';
export const assetFilterProperties={
 asset_id:{type:'integer',minimum:1,description:'可选，检索此资产及下属服务/接口的关联信息。主机限同 host，服务限协议/端口，接口精确；不自动含子域或同 IP 站点，不扩大任务读取权限。'},
 scope:{type:'string',enum:['current_assets','task'],description:'可选，默认优先当前推进资产；task 查询当前任务完整范围。指定 asset_id 时优先按该资产过滤。'},
};
export type AssetFilter={asset_id?:number;scope?:'current_assets'|'task'};
export async function resolveAssetFilter(c:ToolRunContext,args:AssetFilter,explicitSelection=false):Promise<number[]|undefined>{
 if(args.asset_id!==undefined){
  if(!Number.isSafeInteger(args.asset_id)||args.asset_id<=0)throw new Error('asset_id 必须是正整数');
  return expandAssetScope(c.db,c.taskID,[args.asset_id]);
 }
 if(args.scope==='task')return;
 if(args.scope!==undefined&&args.scope!=='current_assets')throw new Error('未知资产检索范围');
 if(args.scope==='current_assets'||!explicitSelection&&['worker','planner'].includes(c.role))return (await currentAssetFocus(c)).asset_ids;
}

export async function currentAssetFocus(c:Pick<ToolRunContext,'db'|'taskID'|'expID'|'intentID'|'contextAssetIDs'>,eventNodeIDs:number[]=[]){
 if(c.contextAssetIDs!==undefined)return {asset_ids:await expandAssetScope(c.db,c.taskID,c.contextAssetIDs),has_more:false};
 const rows=(await c.db.query(`WITH candidates AS (
  SELECT a.asset_id,CASE WHEN n.id=ANY($4::bigint[]) THEN 0 WHEN n.state='running' THEN 1 ELSE 2 END priority
  FROM exploration_nodes n JOIN exploration_context_assets a ON a.node_id=n.id
  JOIN tasks t ON t.id=$1 AND t.exploration_id=n.exploration_id AND t.deleted_at IS NULL
  WHERE n.exploration_id=$2 AND exploration_node_readable($2,n.id) AND
   CASE WHEN $3::bigint IS NOT NULL THEN n.id=$3 OR EXISTS (
    SELECT 1 FROM exploration_edges e WHERE e.exploration_id=$2 AND e.src_id=$3 AND e.dst_id=n.id AND e.rel='yields')
   ELSE n.id=ANY($4::bigint[]) OR n.kind='intent' AND n.state IN ('running','open') END
 ) SELECT asset_id,min(priority) priority FROM candidates GROUP BY asset_id ORDER BY min(priority),asset_id LIMIT 51`,
 [c.taskID,c.expID,c.intentID??null,eventNodeIDs])).rows;
 return {asset_ids:await expandAssetScope(c.db,c.taskID,rows.slice(0,50).map(r=>Number(r.asset_id))),has_more:rows.length>50};
}

export async function contextAssetBindings(db:Database,expID:number,nodeIDs:number[]){
 if(!nodeIDs.length)return new Map<number,{asset_id:number;binding:string}[]>();
 const rows=(await db.query(`SELECT n.id,a.asset_id,a.binding FROM exploration_nodes n
 CROSS JOIN LATERAL (SELECT asset_id,binding FROM exploration_context_assets x WHERE x.node_id=n.id ORDER BY asset_id LIMIT 51) a
 WHERE n.exploration_id=$1 AND n.id=ANY($2::bigint[]) AND exploration_node_readable($1,n.id)`,[expID,nodeIDs])).rows;
 const bindings=new Map<number,{asset_id:number;binding:string}[]>();
 for(const row of rows){const id=Number(row.id);const list=bindings.get(id)??[];list.push({asset_id:Number(row.asset_id),binding:String(row.binding)});bindings.set(id,list);}
 return bindings;
}

export async function contextBindingReceipt(db:Database,expID:number,nodeID:number){
 const bindings=(await contextAssetBindings(db,expID,[nodeID])).get(nodeID)??[];
 return {context_assets:bindings.slice(0,50),context_assets_truncated:bindings.length>50,
  ...(!bindings.length?{asset_binding_note:'尚未关联资产，可通过 scope="task" 查询；请在后续写回时明确实际 asset_ids。'}:
   bindings.some(b=>b.binding==='intent_context')?{asset_binding_note:'仅按来源意图建立检索关联，实际受影响资产与覆盖率仍以显式 asset_ids 和证据为准。'}:{})};
}

export function contextAssetSummary(bindings:{asset_id:number;binding:string}[]=[]){
 return {context_assets:bindings.slice(0,8),...(bindings.length>8?{context_assets_truncated:true}: {})};
}

export async function assertNodeAsset(c:Pick<ToolRunContext,'db'|'taskID'>,nodeID:number,assetID?:number){
 if(assetID===undefined)return;
 if(!Number.isSafeInteger(assetID)||assetID<=0)throw new Error('asset_id 必须是正整数');
 const ids=await expandAssetScope(c.db,c.taskID,[assetID]);
 if(!(await c.db.query('SELECT 1 FROM exploration_context_assets WHERE node_id=$1 AND asset_id=ANY($2::bigint[]) LIMIT 1',[nodeID,ids])).rowCount)
  throw new Error('该引用未关联指定资产；可移除 asset_id 显式读取跨资产依赖，不代表证据不存在');
}

/** Keep every event identity deliverable, but do not preload off-focus evidence. */
export async function focusPlannerChanges(db:Database,expID:number,changes:unknown[],assetIDs:number[]){
 const ids=changes.flatMap(v=>{const c=v as {ref?:string;kind?:string};return ['fact','finding'].includes(c?.kind??'')&&/^node:\d+$/.test(c.ref??'')?[Number(c.ref!.slice(5))]:[];});
 const bindings=await contextAssetBindings(db,expID,ids);
 // Display bindings are bounded, but matching must inspect every association.
 const matching=new Set(ids.length&&assetIDs.length?(await db.query(`SELECT DISTINCT a.node_id
  FROM exploration_context_assets a JOIN exploration_nodes n ON n.id=a.node_id
  WHERE n.exploration_id=$1 AND a.node_id=ANY($2::bigint[]) AND a.asset_id=ANY($3::bigint[])
   AND exploration_node_readable($1,n.id)`,[expID,ids,assetIDs])).rows.map(r=>Number(r.node_id)):[]);
 return changes.map(value=>{
  const change=value as Record<string,unknown>;
  const id=typeof change?.ref==='string'?Number(change.ref.slice(5)):NaN;
  if(!ids.includes(id)||change.state==='origin')return value;
  const related=bindings.get(id)??[];
  if(matching.has(id))return {...change,...contextAssetSummary(related)};
  return {ref:change.ref,kind:change.kind,state:change.state,version:change.version,source_task_id:change.source_task_id,
   ...contextAssetSummary(related),requires_read:true,read:{ref:change.ref,view:'detail'},
   note:related.length?'其他资产的变化通知；本轮未加载证据，按需读取。':'尚无资产关联的变化通知；不代表无关或无价值，按需读取并核对归属。'};
 });
}
