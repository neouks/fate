import type {Database} from '../db/index.js';
export type TaskGateMode='block'|'off'|'ask';
export function parseTaskGateMode(value:unknown):TaskGateMode {
 if(value===undefined)return 'block';
 if(value!=='block'&&value!=='off'&&value!=='ask')throw Object.assign(new Error('模型审计拦截策略只能为 block、off 或 ask'),{statusCode:400});
 return value;
}
/** NULL means a pre-existing task that continues to follow global policy. */
export async function taskGateMode(db:Database,taskID?:number):Promise<TaskGateMode|null>{
 if(!taskID)return null;
 const row=(await db.query('SELECT command_gate_mode FROM tasks WHERE id=$1',[taskID])).rows[0];
 if(!row)throw new Error('任务不存在，无法读取审计策略');
 return row.command_gate_mode==null?null:parseTaskGateMode(row.command_gate_mode);
}
