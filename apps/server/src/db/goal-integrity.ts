import type {Database} from './index.js';
import {resolveGraphNode} from './graph_view.js';
import {saveGoalCompletionFinding,validateGoalCompletionReport,type GoalCompletionReport} from './goal-completion.js';
export {isCoverageGoal} from './goal-criteria.js';

const conflict=(message:string)=>Object.assign(new Error(message),{statusCode:409});
async function lockGoal(db:Database,taskID:number,goalID:number){
 // Proofs serialize on the graph lock; they do not update the task row.
 // SHARE blocks pause/delete but permits graph-writer FK checks (KEY SHARE).
 // FOR UPDATE here formed a task-row / graph-lock deadlock with Worker completion.
 const task=(await db.query('SELECT * FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR SHARE',[taskID])).rows[0];
 if(!task)throw Object.assign(new Error('任务不存在'),{statusCode:404});
 await db.query('SELECT pg_advisory_xact_lock($1)',[-Number(task.exploration_id)]);
 const goal=(await db.query("SELECT id,payload,state,goal_text_hash(id) hash,goal_verification_method(payload) verification_method FROM exploration_nodes WHERE id=$1 AND exploration_id=$2 AND kind='goal'",[goalID,task.exploration_id])).rows[0];
 if(!goal)throw Object.assign(new Error('目标不存在'),{statusCode:404});
 return {task,goal};
}
export async function proposeGoalAcceptance(db:Database,taskID:number,goalID:number,evidenceID:number,note='',call?:string,assertOwnership?:(tx:Database)=>Promise<void>,completionReport?:GoalCompletionReport){
 validateGoalCompletionReport(completionReport);
 return db.transaction(async tx=>{
  await assertOwnership?.(tx);
  const {task,goal}=await lockGoal(tx,taskID,goalID);
  const text=String((goal.payload as Record<string,unknown>).text??'');
  const method=String(goal.verification_method);
  const {node}=await resolveGraphNode(tx,taskID,Number(task.exploration_id),evidenceID);
  if(!['fact','finding'].includes(node.kind)||node.state!=='confirmed'||node.payload.acceptance_status==='unverified'||['inferred','unknown'].includes(String(node.payload.observation_type))||(method!=='coverage'&&node.payload.observation_type==='negative'))throw conflict('需要已确认的实际证据，不能用推测或负面结论代替目标达成');
  const finding=node.kind==='finding'?(await tx.query('SELECT evidence,status FROM findings WHERE node_id=$1',[evidenceID])).rows[0]:undefined;
  const observed=finding?.evidence??node.payload.evidence;
  if(typeof observed!=='string'||!observed.trim()||finding?.status==='false_positive')throw conflict('证据缺少有效观察内容');
  const coverage=method==='coverage'?(await tx.query('SELECT goal_coverage_snapshot($1) value',[taskID])).rows[0]!.value as {enabled:boolean;denominator:number;tested:number}:null;
  if(coverage&&(!coverage.enabled||coverage.denominator===0||coverage.tested!==coverage.denominator))throw conflict(`覆盖度未达成：${coverage.tested}/${coverage.denominator}，不能确认 100%`);
  const completion=await saveGoalCompletionFinding(tx,{taskID,expID:Number(task.exploration_id),goalID,goalText:text,goalHash:String(goal.hash),evidenceID,report:completionReport});
  const evidenceHash=(await tx.query('SELECT goal_evidence_hash($1) hash',[evidenceID])).rows[0]!.hash;
  const previous=(await tx.query('SELECT * FROM goal_acceptance WHERE task_id=$1 AND goal_id=$2 ORDER BY id DESC LIMIT 1',[taskID,goalID])).rows[0];
  let proof=previous;
  if(!previous||previous.method!==method||previous.goal_hash!==goal.hash||Number(previous.evidence_id)!==evidenceID||previous.evidence_hash!==evidenceHash||previous.status!=='approved'||JSON.stringify(previous.coverage)!==JSON.stringify(coverage)){
   proof=(await tx.query(`INSERT INTO goal_acceptance(task_id,goal_id,goal_hash,goal_text,evidence_id,evidence_hash,method,status,coverage,note,source_call)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [taskID,goalID,goal.hash,text,evidenceID,evidenceHash,method,'approved',coverage,note,call??null])).rows[0];
  }
  await tx.query('UPDATE goal_acceptance SET completion_finding_id=$2 WHERE id=$1 AND completion_finding_id IS DISTINCT FROM $2',[proof!.id,completion.findingID]);
  const graph=tx.exploration(Number(task.exploration_id));
  await graph.link(evidenceID,'proves',goalID);
  if(goal.state!=='met')await graph.setNodeState(goalID,'met');
  const counts=await tx.exploration(Number(task.exploration_id)).executionCounts();
  if(!(await tx.query('SELECT goal_acceptance_valid($1) valid',[proof!.id])).rows[0]?.valid)throw conflict('目标达成发现或源证据已变化，请重新读取后整理提交');
  return {goal_id:goalID,acceptance_id:String(proof!.id),completion_finding_id:completion.findingID,completion_finding_node_id:completion.nodeID,met:true,verification:method==='coverage'?'host_verified':'evidence_verified',
    goal_operator:counts.goalOperator,completion_satisfied:counts.goalsSatisfied,all_goals_met:counts.goalsReady&&counts.goals>0&&counts.met===counts.goals,goals:counts.goals,met_count:counts.met,remaining:counts.goals-counts.met};
 });
}
export async function goalAcceptanceDetails(db:Database,taskID:number,goalID:number){
 const row=(await db.query(`SELECT p.*,goal_acceptance_valid(p.id) valid,
  p.goal_hash=goal_text_hash(p.goal_id) AND p.evidence_hash=goal_evidence_hash(p.evidence_id) fresh
  FROM goal_acceptance p JOIN tasks t ON t.id=p.task_id JOIN exploration_nodes g ON g.id=p.goal_id AND g.exploration_id=t.exploration_id
  WHERE p.task_id=$1 AND p.goal_id=$2 AND t.deleted_at IS NULL ORDER BY p.id DESC LIMIT 1`,[taskID,goalID])).rows[0];
 if(!row)return null;
 const task=await db.tasks().getTask(taskID);if(!task)return null;
 const {node}=await resolveGraphNode(db,taskID,task.exploration_id,Number(row.evidence_id));
 return {...row,method:String(row.method),status:String(row.status),fresh:row.fresh===true,goal_hash:String(row.goal_hash),evidence_hash:String(row.evidence_hash),id:String(row.id),goal_id:String(row.goal_id),evidence_id:String(row.evidence_id),evidence_kind:node.kind,evidence_summary:String(node.payload.summary??node.payload.text??''),state:row.valid?'met':'open'};
}
