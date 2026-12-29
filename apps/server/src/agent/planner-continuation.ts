export const PLANNER_FALLBACK_TOOLS=['graph_overview','context_get','context_search'];

/** Shared by defaults, custom-prompt host protocol and the bounded round reminder. */
export const PLANNER_CONTINUATION_GUIDANCE=`【未完成目标持续推进】
托管任务的目标完成条件未满足、当前无 open/running 意图，且存在符合授权、操作约束及前置条件的可执行方向时，本轮至少用 add_intent 提交一个推进未完成目标的意图，并核对实际回执。结合已知方向查重，信息不足才查询；已有活跃工作也可派前置已满足且互不依赖的新方向。保留人工暂停、取消、主动停止、手工模式和任务超时限制，不重派已有工作或绕过人工控制。
已有证据足以支持目标时，直接引用证据调用 prove_goal 提交验收，以返回的 met/completion_satisfied 为准；按宿主 goal_completion.operator 判定：AND 要求全部目标验收通过，OR 只需任一目标验收通过。completion_satisfied=true 后不再为其余目标追加工作，等待宿主收尾。结束本轮不等于任务完成，零派单也不代表目标达成。
确实受阻时记录尚未完成的目标、具体缺少的授权/输入/依赖/证据以及恢复条件；需要跨轮保存的待办用 todo_write。轮末说明本轮实际派单数、未完成目标和等待原因。比较历史意图时，以实际工作和验收结果为准；仅变更编号、措辞或泛泛回顾上一条记录属于重复。新增意图后重新计数，无活跃意图时宿主按配置心跳与 120 秒中的较小值重评，失败沿用退避。`;

export const PLANNER_CONTINUATION_WRAPUP='本轮预算将尽，不再查找新方向。已有充分证据则 prove_goal 提交验收；目标未完成、无 open/running 且已确定符合授权和约束的可执行方向时，至少提交一个推进目标的意图并核对回执。受阻则保存具体缺少条件及恢复条件，不凑单、不绕过人工控制。简述实际派单数、未完成目标和等待原因；结束本轮不等于任务完成。';
