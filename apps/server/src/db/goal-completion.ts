import type {Database} from './index.js';
import {resolveGraphNode} from './graph_view.js';
import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';

export interface GoalCompletionReport {
 summary:string;
 steps:{action:string;observation:string;evidence_node_ids:number[]}[];
 result:string;
 limitations:string;
}
export const goalCompletionReportSchema={type:'object',additionalProperties:false,properties:{
 summary:{type:'string',minLength:1,maxLength:2000,description:'本项目标达成结论'},
 steps:{type:'array',minItems:1,maxItems:30,description:'按真实执行顺序整理关键步骤，每步关联已读取的事实或漏洞证据，不编造过程',items:{type:'object',additionalProperties:false,properties:{
  action:{type:'string',minLength:1,maxLength:4000,description:'实际执行的方法、入口和条件'},
  observation:{type:'string',minLength:1,maxLength:8000,description:'该步骤实际观察到的结果及其证明作用'},
  evidence_node_ids:{type:'array',minItems:1,maxItems:20,uniqueItems:true,items:{type:'integer',minimum:1}},
 },required:['action','observation','evidence_node_ids']}},
 result:{type:'string',minLength:1,maxLength:8000,description:'对照目标说明实际达成结果；量化目标给出实测值'},
 limitations:{type:'string',minLength:1,maxLength:4000,description:'已测范围、未覆盖部分与结论限制；没有已知限制时明确说明'},
},required:['summary','steps','result','limitations']};

const invalid=(message:string)=>Object.assign(new Error(message),{statusCode:409});
export function validateGoalCompletionReport(value:unknown):asserts value is GoalCompletionReport{
 const r=value as GoalCompletionReport|undefined;
 const text=(v:unknown,max:number)=>typeof v==='string'&&!!v.trim()&&v.length<=max;
 if(!r||!text(r.summary,2000)||!text(r.result,8000)||!text(r.limitations,4000)||!Array.isArray(r.steps)||!r.steps.length||r.steps.length>30||r.steps.some(s=>!s||!text(s.action,4000)||!text(s.observation,8000)||!Array.isArray(s.evidence_node_ids)||!s.evidence_node_ids.length||s.evidence_node_ids.length>20||s.evidence_node_ids.some(id=>!Number.isSafeInteger(id)||id<1)))
  throw invalid('完成目标前必须提供 completion_report：summary、steps（action、observation、evidence_node_ids）、result、limitations，宿主会先保存独立的目标达成 finding。');
}

const block=(value:string)=>{const fence='`'.repeat(Math.max(3,...[...value.matchAll(/`+/g)].map(m=>m[0].length+1)));return `${fence}text\n${value}\n${fence}`;};

/** Called under the goal transaction/graph lock. A failed report write rolls back the proof. */
export async function saveGoalCompletionFinding(db:Database,input:{taskID:number;expID:number;goalID:number;goalText:string;goalHash:string;evidenceID:number;report:GoalCompletionReport}){
 const {taskID,expID,goalID,goalText,goalHash,evidenceID,report}=input;
 validateGoalCompletionReport(report);
 const ids=[...new Set(report.steps.flatMap(s=>s.evidence_node_ids))].sort((a,b)=>a-b);
 if(!ids.includes(evidenceID))throw invalid('目标达成过程必须引用 evidence_node_id 指定的主要证据');
 // Keep all source versions stable until the report and proof commit together.
 await db.query('SELECT id FROM exploration_nodes WHERE id=ANY($1::bigint[]) ORDER BY id FOR SHARE',[ids]);
 await db.query('SELECT id FROM findings WHERE node_id=ANY($1::bigint[]) ORDER BY id FOR SHARE',[ids]);
 const references:{node_id:number;hash:string;task_id:number}[]=[],evidence:string[]=[],sourceFindingIDs:number[]=[];
 for(const id of ids){
  const {node,taskID:sourceTaskID}=await resolveGraphNode(db,taskID,expID,id);
  if(!['fact','finding'].includes(node.kind)||node.state!=='confirmed'||['inferred','unknown'].includes(String(node.payload.observation_type))||node.payload.acceptance_status==='unverified')throw invalid(`过程证据 #${id} 不是已确认的实际观察`);
  const f=(await db.query('SELECT id,task_id,evidence,status,goal_id FROM findings WHERE node_id=$1',[id])).rows[0];
  if(f?.goal_id!=null)throw invalid('目标达成报告不能循环作为目标证明，请引用原始事实或漏洞');
  const original=f?.evidence??node.payload.evidence;
  if(typeof original!=='string'||!original.trim()||f?.status==='false_positive')throw invalid(`过程证据 #${id} 缺少有效原文`);
  references.push({node_id:id,hash:String((await db.query('SELECT goal_evidence_hash($1) hash',[id])).rows[0]!.hash),task_id:sourceTaskID});
  evidence.push(`### 证据节点 #${id}\n\n${block(original)}`);
  if(f&&Number(f.task_id)===taskID)sourceFindingIDs.push(Number(f.id));
 }
 const anchors=(await db.query('SELECT DISTINCT asset_id FROM exploration_context_assets WHERE node_id=ANY($1::bigint[]) AND task_asset_linked($2,asset_id) ORDER BY asset_id',[ids,taskID])).rows.map(r=>Number(r.asset_id));
 const name=`目标达成：${goalText}`;
 const markdown=`# ${name}\n\n## 达成结论\n\n${report.summary}\n\n## 执行过程\n\n${report.steps.map((s,i)=>`### ${i+1}. ${s.action}\n\n${s.observation}\n\n证据：${s.evidence_node_ids.map(id=>`节点 #${id}`).join('、')}`).join('\n\n')}\n\n## 验收结果\n\n${report.result}\n\n## 范围与限制\n\n${report.limitations}\n\n## 原始证据\n\n${evidence.join('\n\n')}`;
 const stored={...report,goal_hash:goalHash,evidence_node_id:evidenceID,references,
  report_hash:createHash('md5').update(markdown).digest('hex'),evidence_hash:createHash('md5').update(evidence.join('\n\n')).digest('hex')};
 const graph=db.exploration(expID);
 const previous=(await db.query('SELECT id,node_id,goal_completion,report,evidence,status,report_evidence_version,evidence_version FROM findings WHERE task_id=$1 AND goal_id=$2 FOR UPDATE',[taskID,goalID])).rows[0];
 if(previous&&isDeepStrictEqual(previous.goal_completion,stored)&&previous.report===markdown&&previous.evidence===evidence.join('\n\n')&&previous.status==='confirmed'&&previous.report_evidence_version===previous.evidence_version&&
  (await graph.getNode(Number(previous.node_id)))?.state==='confirmed')return {findingID:Number(previous.id),nodeID:Number(previous.node_id)};
 const payload={finding_kind:'goal_completion',goal_id:goalID,name,vulnclass:'目标达成',severity:'info',summary:report.summary,observation_type:'observed',evidence_node_ids:ids};
 let nodeID=Number(previous?.node_id);
 if(!nodeID)nodeID=await graph.addNode('finding',payload,0,'confirmed','system',anchors);
 else {
  await db.query("UPDATE exploration_nodes SET payload=$2,state='confirmed',content_version=content_version+1 WHERE id=$1",[nodeID,payload]);
  await db.query('DELETE FROM exploration_anchors WHERE node_id=$1',[nodeID]);
  for(const asset of anchors)await db.query('INSERT INTO exploration_anchors(node_id,asset_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[nodeID,asset]);
 }
 const finding=(await db.query(`INSERT INTO findings(task_id,node_id,goal_id,goal_completion,vulnclass,name,severity,summary,evidence,report,worker,asset_ids,status)
  VALUES($1,$2,$3,$4,'目标达成',$5,'info',$6,$7,$8,'system',$9,'confirmed')
  ON CONFLICT(task_id,goal_id) WHERE goal_id IS NOT NULL DO UPDATE SET node_id=excluded.node_id,goal_completion=excluded.goal_completion,
   name=excluded.name,summary=excluded.summary,evidence=excluded.evidence,report=excluded.report,asset_ids=excluded.asset_ids,status='confirmed'
  RETURNING id`,[taskID,nodeID,goalID,stored,name,report.summary,evidence.join('\n\n'),markdown,JSON.stringify(anchors)])).rows[0]!;
 const findingID=Number(finding.id);
 await db.query('DELETE FROM finding_traffic_bindings WHERE finding_id=$1',[findingID]);
 await db.query(`INSERT INTO finding_traffic_bindings(finding_id,snapshot_id,role,note,position)
  SELECT $1,snapshot_id,'supporting','目标达成证据引用',row_number() OVER(ORDER BY snapshot_id)::int FROM finding_traffic_bindings
  WHERE finding_id=ANY($2::bigint[]) GROUP BY snapshot_id ON CONFLICT DO NOTHING`,[findingID,sourceFindingIDs]);
 await db.query('UPDATE findings SET report_evidence_version=evidence_version WHERE id=$1',[findingID]);
 for(const id of ids)if(references.find(r=>r.node_id===id)?.task_id===taskID)await graph.link(id,'derived_from',nodeID);
 await graph.link(nodeID,'proves',goalID);
 return {findingID,nodeID};
}
