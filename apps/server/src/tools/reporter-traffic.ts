import {searchTraffic,trafficSearchSchema,type TrafficQuery} from '../evidence/search.js';
import {domainTool} from './define.js';
import type {ToolRunContext} from './context.js';
import {bindEvidence,TRAFFIC_ROLES,type TrafficBindingInput} from '../evidence/store.js';

export const REPORTER_TRAFFIC_TOOLS=['bind_finding_traffic'];
const findingIDProperty={type:'integer',minimum:1};
export function reporterTrafficTools(ctx:ToolRunContext){
 async function finding(c:ToolRunContext,id:number){
  const f=(await c.db.query('SELECT id,task_id,evidence_version FROM findings WHERE id=$1 AND ($2::bigint=0 OR task_id=$2) AND finding_readable(id)',[id,c.taskID])).rows[0];
  if(!f)throw new Error('漏洞不存在或不属于当前任务');
  return f;
 }
 return [domainTool<TrafficQuery&{finding_id:number}&Record<string,unknown>>({
  name:'search_finding_traffic',readOnly:true,
  description:'按漏洞所属任务和完整性检索已有流量，通过 context_get 核对两侧报文。该工具只读，next 保留原查询条件。',
  parameters:{...trafficSearchSchema,properties:{...trafficSearchSchema.properties,finding_id:findingIDProperty},required:['finding_id']},
  async run(args,c){
   const f=await finding(c,args.finding_id);
   const result=await searchTraffic(c.db,Number(f.task_id),args);
   return {...result,finding_id:args.finding_id,evidence_version:Number(f.evidence_version),body_tool:'context_get'};
  },
 },ctx),domainTool<TrafficBindingInput&{finding_id:number;evidence_version:number}>({
  name:'bind_finding_traffic',
  description:'将人工或 Reporter 已核对的同任务流量关联到漏洞。使用最新 evidence_version。绑定后重新读取；重复绑定不改变版本。开关关闭时仍可查询，人工绑定通过漏洞详情完成。',
  parameters:{type:'object',additionalProperties:false,properties:{
   finding_id:findingIDProperty,evidence_version:{type:'integer',minimum:0},traffic_id:{type:'string'},
   role:{type:'string',enum:TRAFFIC_ROLES},note:{type:'string',maxLength:2000},
  },required:['finding_id','evidence_version','traffic_id']},
  async run(args,c){
   if(!await c.db.platform().getBool('agent_traffic_binding',false))throw new Error('Reporter 绑定已关闭，可在漏洞详情人工绑定');
   const f=await finding(c,args.finding_id);
   const result=await bindEvidence(c.db,args.finding_id,[args],Number(f.task_id),{version:args.evidence_version});
   return {finding_id:result.finding_id,evidence_version:result.version,changed:result.changed,traffic_id:args.traffic_id};
  },
 },ctx)];
}
