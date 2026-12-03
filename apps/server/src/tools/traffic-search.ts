import {trafficSearchSchema,searchTraffic,type TrafficQuery} from '../evidence/search.js';
import {domainTool} from './define.js';
import type {ToolRunContext} from './context.js';

export {trafficSearchSchema};
export function trafficSearchTool(ctx:ToolRunContext){return domainTool<TrafficQuery&Record<string,unknown>>({
 name:'traffic_search',
 readOnly:true,
 description:'检索当前任务已保存的 HTTP 流量。可按 URL、意图、方法、状态和完整性筛选。按 next 续页，通过 context_get 读取 request_ref 和 response_ref 对应的完整报文。',
 parameters:trafficSearchSchema,
 run:(args,c)=>searchTraffic(c.db,c.taskID,args),
},ctx);}
