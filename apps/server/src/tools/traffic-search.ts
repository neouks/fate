import {trafficSearchSchema,searchTraffic,type TrafficQuery} from '../evidence/search.js';
import {domainTool} from './define.js';
import type {ToolRunContext} from './context.js';
import {resolveAssetFilter} from '../db/asset-context.js';

export {trafficSearchSchema};
export function trafficSearchTool(ctx:ToolRunContext){return domainTool<TrafficQuery&Record<string,unknown>>({
 name:'traffic_search',
 readOnly:true,
 description:'检索当前任务已保存的 HTTP 流量。可按 URL、意图、方法、状态和完整性筛选；报告时传 finding_id，按漏洞归属查询并返回 evidence_version。按 next 续页，通过 context_get 读取 request_ref 和 response_ref 对应的完整报文。',
 parameters:trafficSearchSchema,
 async run(args,c){
  const assetIDs=await resolveAssetFilter(c,args,args.finding_id!==undefined||args.intent_id!==undefined||!!args.query);
  if(args.finding_id===undefined)return searchTraffic(c.db,c.taskID,args,assetIDs);
  const finding=(await c.db.query('SELECT task_id,evidence_version FROM findings WHERE id=$1 AND ($2::bigint=0 OR task_id=$2) AND finding_readable(id)',[args.finding_id,c.taskID])).rows[0];
  if(!finding)throw new Error('漏洞不存在或不属于当前任务');
  const result=await searchTraffic(c.db,Number(finding.task_id),args,assetIDs);
  return {...result,finding_id:args.finding_id,evidence_version:Number(finding.evidence_version),body_tool:'context_get'};
 },
},ctx);}
