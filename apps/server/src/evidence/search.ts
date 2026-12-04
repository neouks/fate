import type {Database} from '../db/index.js';
import {trafficSummary} from './store.js';
import {trafficCursorSchema,trafficPagePosition,trafficPageContinuation} from './traffic-page.js';

export const trafficSearchSchema={type:'object',additionalProperties:false,properties:{
 finding_id:{type:'integer',minimum:1,description:'按漏洞所属任务查询并返回 evidence_version；仅允许读取当前任务的漏洞'},
 query:{type:'string',maxLength:1000,description:'按 URL 子串筛选'},
 intent_id:{type:'integer',minimum:1,description:'按实际采集意图筛选'},
 method:{type:'string',maxLength:32},
 status:{type:'integer',minimum:0,maximum:599},
 complete:{type:'boolean',description:'true 仅返回两侧均完整的报文'},
 limit:{type:'integer',minimum:1,maximum:20},
 cursor:trafficCursorSchema,
}};

export interface TrafficQuery {
 finding_id?:number;
 query?:string;
 intent_id?:number;
 method?:string;
 status?:number;
 complete?:boolean;
 limit?:number;
 cursor?:string;
}

export async function searchTraffic<T extends TrafficQuery&Record<string,unknown>>(db:Database,taskID:number,args:T){
 if(!Number.isSafeInteger(taskID)||taskID<=0)throw Object.assign(new Error('必须先绑定任务才能检索流量'),{statusCode:400});
 const limit=args.limit??10;
 const filters=[taskID,args.query??'',args.intent_id??null,args.method?.toUpperCase()??null,args.status??null,args.complete??null];
 const scope=[...filters,args.finding_id??null];
 const position=trafficPagePosition(args.cursor,scope);
 const rows=(await db.query(
  'SELECT s.id,s.captured_at,s.url,s.method,s.status,s.intent_id,s.capture_source,s.request_state,s.response_state,s.req_len,s.resp_len '+
  'FROM traffic_evidence_snapshots s JOIN traffic_exchanges e ON e.id=s.id JOIN tasks t ON t.id=s.task_id AND t.deleted_at IS NULL '+
  'WHERE s.task_id=$1 AND e.task_id=$1 AND ($2=\'\' OR position(lower($2) in lower(s.url))>0) '+
  'AND ($3::bigint IS NULL OR s.intent_id=$3) AND ($4::text IS NULL OR s.method=$4) AND ($5::integer IS NULL OR s.status=$5) '+
  "AND ($6::boolean IS NULL OR ((s.request_state='complete' AND s.response_state='complete')=$6)) "+
  'AND (s.intent_id IS NULL OR exploration_node_readable(t.exploration_id,s.intent_id)) '+
  'AND ($8::bigint IS NULL OR (s.captured_at,s.id)<($8,$9::text)) ORDER BY s.captured_at DESC,s.id DESC LIMIT $7',
  [...filters,limit+1,...position])).rows;
 return {items:rows.slice(0,limit).map(trafficSummary),...trafficPageContinuation(args,scope,rows,limit)};
}
