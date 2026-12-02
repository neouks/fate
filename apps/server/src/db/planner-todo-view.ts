import type {Database} from './index.js';
import type {TodoItem} from '../tools/context.js';

export type TodoDisplayStatus=TodoItem['status']|'finished'|'stopped'|'blocked'|'not_continued';
export type PlannerTodoView=TodoItem&{display_status?:TodoDisplayStatus;linked_intent?:{id:number;state:string}};
const terminalTasks=new Set(['done','failed','timeout']);
const intentStatuses:Record<string,TodoDisplayStatus>={open:'pending',running:'in_progress',done:'finished',stopped:'stopped',blocked:'blocked',exhausted:'blocked'};

/** Explicit links are preferred. Legacy compatibility recognizes only a leading
 * #ID, never a reference buried in prose or a reference to another task. */
function intentID(todo:TodoItem):number|undefined {
 if(todo.intent_id!==undefined)return Number.isSafeInteger(todo.intent_id)&&todo.intent_id>0?todo.intent_id:undefined;
 const id=Number(/^#([1-9][0-9]{0,14})(?:[^0-9]|$)/u.exec(todo.content)?.[1]);
 return Number.isSafeInteger(id)&&id>0?id:undefined;
}
export function projectPlannerTodos(todos:TodoItem[],states:Record<string,string>,taskStatus:string):PlannerTodoView[]{
 return todos.slice(0,50).map(todo=>{
  const id=intentID(todo),state=id===undefined?undefined:states[String(id)];
  if(id!==undefined&&state&&intentStatuses[state]){
   // A worker's lifecycle is not the planner's acceptance decision.
   const display_status=todo.status==='completed'?'completed':terminalTasks.has(taskStatus)&&['open','running'].includes(state)?'not_continued':intentStatuses[state];
   return {...todo,display_status,linked_intent:{id,state}};
  }
  if(terminalTasks.has(taskStatus)&&todo.status!=='completed')return {...todo,display_status:'not_continued'};
  return {...todo};
 });
}

/** A single committed snapshot keeps the plan and execution badges consistent.
 * This is a read-only UI projection; it never changes the planner's saved list. */
export async function readPlannerTodoView(db:Database,expID:number):Promise<PlannerTodoView[]>{
 const row=(await db.query<{planner_todos:TodoItem[];task_status:string;intent_states:Record<string,string>}>(`SELECT e.planner_todos,
  (SELECT status FROM tasks WHERE exploration_id=e.id AND deleted_at IS NULL) task_status,
  COALESCE((SELECT jsonb_object_agg(n.id::text,n.state)
   FROM jsonb_array_elements(e.planner_todos) WITH ORDINALITY entries(todo,position)
   CROSS JOIN LATERAL (SELECT CASE WHEN todo ? 'intent_id' THEN
    CASE WHEN todo->>'intent_id' ~ '^[1-9][0-9]{0,14}$' THEN todo->>'intent_id' END
    ELSE substring(todo->>'content' FROM '^#([1-9][0-9]{0,14})([^0-9]|$)') END id) ref
   JOIN exploration_nodes n ON n.id=ref.id::bigint AND n.exploration_id=e.id AND n.kind='intent'
   WHERE entries.position<=50 AND exploration_node_readable(e.id,n.id)),'{}'::jsonb) intent_states
  FROM explorations e WHERE e.id=$1`,[expID])).rows[0];
 return row?projectPlannerTodos(row.planner_todos,row.intent_states,row.task_status):[];
}
