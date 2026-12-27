import {domainTool} from './define.js';
import type {ToolRunContext} from './context.js';

export function completeAutoTaskTool(ctx:ToolRunContext){
  return domainTool<{summary:string}>({
    name:'complete_auto_task',
    description:'自动场景收尾。确认没有仍在执行的工作或有依据的新方向后，说明已覆盖范围与剩余限制，提交结束决定。仅 Planner 可用。',
    parameters:{type:'object',additionalProperties:false,properties:{summary:{type:'string',minLength:20,maxLength:4000}},required:['summary']},
    async run(args,c){
      if(c.role!=='planner')throw new Error('只有 Planner 可以结束自动场景');
      const row=(await c.db.query(`UPDATE tasks SET auto_finish_requested_at=now()
        WHERE id=$1 AND exploration_id=$2 AND auto_scenario IS NOT NULL AND status='running'
          AND execution_mode='managed' AND NOT paused AND NOT queued
          AND NOT EXISTS (SELECT 1 FROM exploration_nodes WHERE exploration_id=$2
            AND kind='intent' AND state IN ('open','running'))
        RETURNING id`,[c.taskID,c.expID])).rows[0];
      if(!row)throw new Error('当前自动场景仍有待执行或运行中的意图，或任务状态不允许收尾');
      await c.db.query("INSERT INTO blackboard_wakeups(exploration_id,event_key,kind) VALUES($1,$2,'bootstrap') ON CONFLICT DO NOTHING",[c.expID,`auto-finish:${c.toolCallID??Date.now()}`]);
      c.hooks.platform?.notify(c.taskID);
      return {requested:true,summary:args.summary,condition:'待宿主确认在跑工作结束后完成任务'};
    },
  },ctx);
}
