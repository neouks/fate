import type { Database } from './index.js';
import type { Node } from './exploration.js';

// All arguments are internal SQL expressions. Bind IDs through query parameters.
export function readableTaskSQL(owner:string,reader:string,graph?:string){
  return `${owner}.deleted_at IS NULL
    AND EXISTS (SELECT 1 FROM tasks viewer WHERE viewer.id=${reader} AND viewer.deleted_at IS NULL
      ${graph ? `AND viewer.exploration_id=${graph}` : ''})
    AND (${owner}.id=${reader} OR ${owner}.id IN (SELECT source_task_id FROM task_relations WHERE task_id=${reader}))`;
}

/** Only host-generated denial messages may be promoted into batch diagnostics. */
export class GraphWriteDenied extends Error {}

export async function lockTaskGraph(db:Database,taskID:number,expID:number,worker=false){
  const task=await db.query(`SELECT 1 FROM tasks WHERE id=$1 AND exploration_id=$2
    AND deleted_at IS NULL AND archived_at IS NULL
    AND (NOT $3::boolean OR (status='running' AND NOT paused AND NOT queued)) FOR SHARE`,[taskID,expID,worker]);
  if(!task.rowCount)throw new GraphWriteDenied(worker?'任务已不在运行中或探索图归属已变化，不能写回':'任务已删除、已归档或探索图归属已变化，不能写入');
}

// Aliases f (finding) and t (its owning task) are shared by list and count.
export const FINDING_NODE_MATCHES_TASK = `(f.node_id IS NULL OR EXISTS (
  SELECT 1 FROM exploration_nodes n WHERE n.id=f.node_id AND n.kind='finding'
    AND n.exploration_id=t.exploration_id AND exploration_node_readable(n.exploration_id,n.id)))`;

export const TASK_GRAPH_CTE = `visible AS (
 SELECT n.*,t.id AS source_task_id,t.id<>$1 AS inherited
 FROM exploration_nodes n JOIN tasks t ON t.exploration_id=n.exploration_id
 WHERE ${readableTaskSQL('t','$1')}
 AND exploration_node_readable(n.exploration_id,n.id)
)`;

/** One-level, read-only inheritance. The owning task remains the authorization authority. */
export async function graphSources(db: Database, taskID: number): Promise<Array<{ taskID: number; expID: number }>> {
  const r = await db.query(`SELECT t.id,t.exploration_id FROM task_relations r JOIN tasks t ON t.id=r.source_task_id
    JOIN tasks viewer ON viewer.id=r.task_id AND viewer.deleted_at IS NULL
    WHERE r.task_id=$1 AND t.deleted_at IS NULL ORDER BY t.id`, [taskID]);
  return r.rows.map(r => ({ taskID: Number(r.id), expID: Number(r.exploration_id) }));
}
export async function authorizedNodes(db: Database, taskID: number, expID: number, nodes: Node[]): Promise<Node[]> {
  if(!nodes.length)return [];
  const result=await db.query('SELECT n.id FROM exploration_nodes n JOIN tasks t ON t.exploration_id=n.exploration_id WHERE t.id=$1 AND n.exploration_id=$2 AND n.id=ANY($3::bigint[]) AND exploration_node_readable($2,n.id)',[taskID,expID,nodes.map(n=>n.id)]);
  const allowed=new Set(result.rows.map(r=>Number(r.id)));
  return nodes.filter(n=>allowed.has(n.id));
}
export async function resolveGraphNode(db: Database, taskID: number, expID: number, nodeID: number) {
  const result=await db.exploration(expID).readVisibleNode(taskID,nodeID);
  if(!result)throw new Error(`节点 #${nodeID} 不存在或不属于本任务及直接来源任务`);
  return {...result,inherited:result.taskID!==taskID};
}
