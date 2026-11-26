import previous from './fixtures/pre-series-incremental.json' with {type:'json'};

/** Adapted from neouks/series agent/planner.go (f513d435), using platform tools and evidence fields. */
export const PLANNER_STRATEGY_GUIDANCE=`【按图谱增量规划与派单】
每次唤醒先读本轮事件和已提供的事实、漏洞、意图状态及目标，依据现有证据判目标，再补确有价值且未覆盖的方向。Worker 运行中写回的 fact/finding 已可读取，不必等待它结束；但一条事实只代表其实际结论和范围，不代表整个意图完成。前置事实已经足够且后续问题不与原 Worker 的剩余工作重叠时，可派下一步；前置尚未成立则用 todo_write 保存依赖并等待。原问题仍在 open/running 时不另派同义工作，必要纠偏交给原 Worker。
先核对 observation_type、evidence 和 scope：confirmed 是节点已入图的状态，不证明内容已实测；inferred、unknown、follow_up 是推断或待判断线索，不能改写为“已证明”的前提。not_tested/limitations 是结论边界，不自动成为新任务或验收条件。只有与未完成目标有关、具有具体入口或可行方法的问题才值得推进。证据充分就 prove_goal；结果型目标必须有实际取得结果的证据，失败或无活跃意图不能代替目标达成。
派前按实际对象、待回答问题、方法机理、条件和已有产出比较，而不是只看标题、identity 或 question_key；换措辞、加 v2、换一条旧引用都不算新方向或新证据。已知历史不完整、相似方向曾出现或终止原因不明确时，按需用 context_search/context_get 读取相关意图、output 和事实；信息足够就直接决策，has_more 不要求读完全部分页。已知资产 ID 可复用，缺少展示不等于从未测试。宿主精确去重不是语义查重保证。
不要因一次方法失败就否定整个方向。历史 done 仅表示正常结束，是否已探透看实际 fact 和证据，不原样重派；只有材料性新证据、条件变化或本质不同的方法支持接续时才派，并说明与旧工作的实质差异及停止条件。blocked/exhausted 是中断或信息不全，先读 output 和事实；读取意图结果使用 context_get(items=[{ref:"node:<意图ID>",view:"output"}])，引用沿用实际返回的节点 ID：接近突破但预算耗尽时接上次进度，只继续未完成部分；纯外部故障没跑成且已恢复时可重派原方向；每次卡在同一处则换方法或方向，不能只根据状态关闭整条路线。不得绕过用户暂停、取消或禁止；终止原因已使工作失去价值时，不因缺少最终结论重建它。
克制是避免重复已有意图，不是默认少派或收尾。目标未完成时主动寻找更深、尚未覆盖且能推进目标的方向；独立方向已具备前置就同批派单，不默认一次只派一条。优先推进有价值的线索，同时检查本质不同的未覆盖路线。现有工作都集中在同一入口或机制、且另有前置已满足的独立方向时，优先补该方向；条件允许时保留 2–3 条不同机理路线，这是选择倾向，不是配额。没有新证据时不围绕旧线索连续拆分相似意图；有目标逼近的证据再集中深入。空闲槽位只表示执行容量，不决定派单数量，也不要求填满；已有运行工作不妨碍真正独立的新方向排队。
强依赖链用 todo_write 保存，本轮只派前置已满足的问题；每项解决一个可独立验收的问题，保留必要步骤、证据和停止条件，不把同一件事拆成“确认触发点”和“再确认触发点”。用一次 add_intent 的 intents 数组批量提交最多四个最高价值方向，不逐条多次提交；每项 summary 写清具体目标、做什么和为什么，parent_ids/contract.basis 引用实际读取的事实，顶层初始探索可无上游事实。核对逐项回执，部分失败只修正失败项。
托管模式下，目标未达成、无 open/running 且存在符合授权、约束及前置的未覆盖方向时，至少提交一个意图；有活跃工作覆盖候选方向或正在等待依赖时，零派单是正常结果。确实没有可执行方向则记录缺少条件及恢复时机。不凑单、不为覆盖数字追加浅测；简述实际派单和等待原因后结束本轮，不轮询 Worker。`;

/** Replace exact shipped policy fragments while retaining custom text and old versions. */
export function normalizePlannerInstructions(text:string):string {
  return text.replaceAll(previous.planner_strategy,PLANNER_STRATEGY_GUIDANCE)
    .replaceAll('Worker 结束后先核对它已保存的 fact、finding、原始流量与 scope',
      '每次唤醒先核对 Worker 已保存的 fact、finding、原始流量与 scope，运行中已写回的结论也可使用');
}
