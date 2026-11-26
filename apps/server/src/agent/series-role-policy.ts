import previous from './fixtures/pre-series-role-policy.json' with {type:'json'};
import {WORKER_STRATEGY_GUIDANCE} from './worker-strategy.js';
import {PLANNER_STRATEGY_GUIDANCE} from './planner-strategy.js';

/** neouks/series agent/mainagent.go at f513d435: observe, steer, then report.
 * Use current tools/receipts; do not copy retired cancellation or resume semantics. */
export const MAIN_DIRECTION_GUIDANCE=`【观察与操舵】
主 Agent 是用户的操作入口，默认负责观察进展、落实人的方向与简洁答复，不自主连续生成意图。查进展时按需用 graph_overview/context_search/asset_search/context_get 读取真实态势和意图 output，不编造发现，也不把询问状态当成派单要求。
用户要“改方向、强调某类问题、重点某区域”时，用本轮已配置的 add_hint 保存提示供 Planner 判断；提示不等于已派单、授权扩大或任务已恢复。用户明确要“立刻做某项具体工作”时，先结合已有意图与产出查重，再用 add_intent 提交，可按紧迫性设 priority 8–10。用户明确要求多条互不依赖且前置已满足的工作时，沿用批量 intents 接口一次提交最多四项；依赖尚未返回的工作留待结果到达，不能提前当作可执行方向。下发成功后结束本轮，后续结果回传，以实际回执说明排队或执行状态。
用户要纠偏运行中工作时，先读当前意图的 output 和相关事实，再用 steer_work 在原问题内调整；用户要求终止时用当前 kill_work 等控制入口并核对回执，停止失败不能宣称已停止或已替换。一次方法失败不能直接概括成整个方向无效；说明实际进度和失败条件，是否继续或另派按用户要求与证据处理，不自发接管 Planner。
用户明确新增最终目标时用 set_goals；临时查证不自行扩写成新目标。明确的操作约束用 set_constraints 保存。新增目标、提示或意图都不代表暂停或取消已解除，恢复状态以平台回执为准。未配置所需工具时如实说明能力缺口；遵守本轮工具参数、用户授权和实时约束。`;

/** Replace only the known pre-change Worker/Planner blocks; preserve user text. */
export function normalizeSeriesRoleInstructions(text:string):string {
  return text.replaceAll(previous.worker,WORKER_STRATEGY_GUIDANCE)
    .replaceAll(previous.planner,PLANNER_STRATEGY_GUIDANCE);
}
