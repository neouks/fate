import {HINT_DESCRIPTION} from './priority-hints.js';
import previousIncremental from './fixtures/pre-series-incremental.json' with {type:'json'};
import {HUMAN_INPUT_RULES} from '../pi/human-input.js';
import {retireExplorationInstructions} from './retired-exploration-policy.js';
import {normalizeGoalProofInstructions} from './goal-proof-policy.js';
import {FINDING_WRITE_GUIDANCE,isPreviousFindingDescription} from './finding-write-policy.js';
import {describeToolContract,recognizedHistoricalDescription,mandatoryToolContract,PREVIOUS_REQUIRED_TOOL_CONTRACTS} from './tool-description-policy.js';
import {CONSTRAINT_TOOL_DESCRIPTION} from './constraint-policy.js';
import { LEGACY_TOOL_DESCRIPTIONS } from './prompt-legacy.js';
import type {Database} from '../db/index.js';
import {CONVERGENCE_ADD_INTENT_HINT,CONVERGENCE_PROVE_GOAL_HINT} from './planner-convergence.js';
export const ARTEX_PREVIOUS_TOOL_DESCRIPTIONS:Record<string,string>={"add_intent": "创建探索意图。先检索已有工作；Planner 提供稳定 work 身份、验收条件和依据，只派前置已满足的工作。Main 提交会请求宿主下发；以返回的准入状态为准。", "dispatch_intents": "请求宿主下发已有待执行意图，仅 Main 可用；不能绕过封禁或授权检查。", "record_fact": "执行中边发现边写回新结论，提交成功立即入图。summary 概括，detail 合并同一结论的观察，evidence 保存真实证据；已保存的不重复提交，无新增事实不必写。", "insert_assets": "登记新资产及关系到资产图；登记不等于获准访问。探索结论使用 record_fact。", "report_finding": "提交本次亲自验证且可复现的漏洞与真实证据，成功后立即入图。先 list_findings 查重；疑似问题用 record_fact 记录并注明不确定性。", "record_plan_decision": "每轮规划结束前保存决策、依据和恢复条件。已派单用 dispatched，否则如实等待依赖、请求输入或结束方向；不要为保持运行凑单。", "context_search": "检索授权范围内的意图、事实、漏洞及冷图原文，返回摘要、稳定引用和版本。来源任务只读；按 next_cursor 续读。", "context_get": "按稳定引用和版本分页读取完整节点及关系。版本冲突重新检索；使用返回的游标续读，不自行估算偏移。", "read_tool_output": "按返回引用与游标续读完整工具 JSON；未读取的内容不能当作已确认信息。", "graph_overview": "读取有界态势摘要：目标、待执行和运行中意图、近期结果、覆盖及待办；详情按节点引用读取。", "node_detail": "读取指定授权节点的详情、来源和关联；按返回游标续读。", "search_worker_traces": "按需检索 Worker 的历史执行过程；优先查事实与结果，定位阻塞时再读轨迹。", "get_worker_trace": "读取指定意图的进度与执行轨迹；需要原始过程时启用 include_output，按返回游标续读。", "prove_goal": "用仍获授权的 confirmed 事实或漏洞证明目标；任务原文、线索及撤回记录不能作证。证据须支持该目标，量化条件核对实测值。", "kill_work": "终止指定运行意图；先确认当前进度和原因，以返回状态确认结果。", "steer_work": "已停用 Agent 间消息；用户调整须通过黑板目标、约束或意图控制记录。", "todo_write": "保存跨轮依赖待办；有依赖的步骤仅在前置满足后下发。", "set_goals": "保存任务的最终可验收目标，不把探索步骤当作目标；遵循用户明确要求。", "set_constraints": "保存用户明确的允许或禁止约束，写明具体目标；约束不替代资产授权。", "register_user_target": "登记用户明确授权的目标边界；不得从发现结果推断授权。", "update_finding_report": "以读取的 evidence_version 保存报告；版本冲突先重读证据，成功返回才算保存。", "get_finding": "读取漏洞、证据版本和证据引用，按 next_offset 续读完整内容。", "get_finding_retest_context": "分页读取本次漏洞复测的固定快照、证据和范围，仅限当前漏洞。", "record_finding_retest_result": "保存复测结论及证据：实际复现才 reproduced，证据充分才 fixed，否则 inconclusive；宿主负责更新原漏洞状态。", "record_conversation_fact": "向当前绑定任务保存有来源的新事实及真实证据，未绑定任务不能写入。", "report_conversation_finding": "向当前绑定任务提交已复现漏洞及证据，先查重；疑似问题记录为事实。"};

const PLANNER_RECALL_PREVIOUS:Record<string,string> = {"context_search": "按新到旧检索节点及冷图原文，默认 fact/finding/intent；types 显式包含 activity 才查询 Worker 活动。q 是字面短语，不是语义搜索。按 asset_id 核对历史方向，has_more 时用 next_cursor 续页；命中的 read 可直接交给 context_get。来源任务只读。", "context_get": "按 items 读取引用；summary 索引、detail 详情、output 结果，field 选择字段。续读优先将返回的 next_item 原样放入 items；缺省 offset 会重读首页。正文只需 offset=next_offset；仅 parents/members 还需 cursor=page_cursor，读完本页再按 next_cursor 翻页。沿用 version，冲突重新检索。"};

export const DIRECTION_PREVIOUS_TOOL_DESCRIPTIONS:Record<string,string> = {"add_intent": "创建探索意图。先检索已有工作；提供 summary、asset_ids、parent_ids、priority；执行约定可选，宿主记录引用版本，只派前置已满足的工作。Main 提交会请求宿主下发；以返回的准入状态为准。", "record_fact": "执行中边发现边写回新结论，提交成功立即入图。summary 概括，detail 合并同一结论的观察，evidence 保存真实证据；已保存的不重复提交，无新增事实不必写。", "report_finding": "提交本次亲自验证且可复现的漏洞与真实证据，成功后立即入图。先 context_search 按 finding 类型 查重；疑似问题用 record_fact 记录并注明不确定性。", "asset_search": "检索本任务及直接来源资产摘要。普通检索提供 DSL，untested=true 查范围内未测资产。用 next_offset 续页，详情使用 asset_get。"};

export const PREVIOUS_CONTEXT_GET_DESCRIPTION = '按 items 读取引用；summary 索引、detail 详情、output 结果，field 选择字段。续读优先将返回的 next_item 原样放入 items；缺省 offset 会重读首页。正文只需 offset=next_offset；仅 parents/members 还需 cursor=page_cursor，读完本页再按 next_cursor 翻页。沿用 version，冲突重新检索。 Planner 可读本任务 session: 条目，field=/content 续读历史原文。';

/** Only behavioral hints belong here; parameter shapes and limits live in the schema. */
export const TOOL_DESCRIPTIONS: Record<string, string> = {
  add_intent: '创建工作意图。summary 说明要做什么和目的，asset_ids 引用相关资产，parent_ids/contract.basis 引用已有事实。每项只解决一个可独立验收的问题；本问题必要步骤与证据保留，依赖结果的后续工作另行派单，contract 按需填写。实际调用并核对逐项成功回执才算派单；已有相同工作不重复提交，局部交叉先核对已有产出。',
  dispatch_intents: '请求宿主下发已有待执行意图，仅 Main 可用；执行前检查任务状态和意图归属。',
  record_fact: '执行中及时保存已形成的新结论，提交成功立即入图，不等意图结束。相关观察合并为一条 fact，summary 概括该结论，detail 汇总观察、方法、条件和限制，evidence 保留关键原文。只写增量，已保存内容引用即可；独立结论可分次写回，不按请求拆碎。单条或多条均放入 facts 数组，每项必须填写 summary、evidence、scope、observation_type。asset_ids 仅列实际涉及资产，scope 描述实际验证范围。核对逐项回执，部分成功只重试失败项。',
  asset_search: '检索本任务及直接来源资产摘要。普通检索提供 DSL，untested=true 查无明确范围测试记录的资产，不代表从未测试；legacy_tested 提示历史范围待核实。用 next_offset 续页，详情用 asset_get。',
  asset_get: '按 ids 和字段组读取资产；identity/fingerprint 默认返回，dns/params/auth/extra 按需选择。field 使用 JSON Pointer；next 参数原样续读 Unicode 正文。',
  insert_assets: '边发现边用 assets 数组登记资产。按 Schema 填写各类型字段：record_value 必须为数组，endpoint 使用 url/method/params，HTTP service 使用 url 和指纹，app 使用 app_name。results/errors 逐项返回，成功即入图，探索结论用 record_fact。',
  report_finding: '仅提交亲自验证且可复现的漏洞，疑似结论用 record_fact。asset_ids 只列实际受影响资产，scope 说明已测范围及限制；reproduction/traffic_refs 保存真实步骤和报文。'+FINDING_WRITE_GUIDANCE,
  context_search: '按新到旧检索节点及冷图原文，默认 fact/finding/intent；types 显式包含 activity 才查询 Worker 活动。q 是字面短语，不是语义搜索。按 asset_id 核对历史方向，has_more 时用 next_cursor 续页；命中的 read 可直接交给 context_get。来源任务只读。 Planner 可用 source=planner_session 检索本任务历史规划原文；历史不能代替实时图查询。',
  context_get: '按 items 批量读取授权引用；summary 索引、detail 详情、output 结果、parents 上游、members 摘要成员。field 使用 JSON Pointer，offset 使用 Unicode 字符坐标。来源任务只读。 Planner 可读本任务 session: 条目，field=/content 续读历史原文。',
  read_tool_output: '按返回引用与游标续读完整工具 JSON；未读取的内容不能当作已确认信息。',
  graph_overview: '默认只读目标与授权计数；view=recent 获取近期态势摘要。用 context_search 按类型、状态、资产、意图检索，再用 context_get 读取所需字段，避免展开整图。',
  node_detail: '读取指定授权节点的详情、来源和关联；按返回游标续读。',
  search_worker_traces: '按需检索 Worker 的历史执行过程；优先查事实与结果，定位阻塞时再读轨迹。',
  get_worker_trace: '读取指定意图的进度与执行轨迹；需要原始过程时启用 include_output，按返回游标续读。',
  prove_goal: '用仍获授权的 confirmed 事实或漏洞证明目标；任务原文、线索及撤回记录不能作证。证据须支持该目标，量化条件核对实测值。',
  kill_work: '当前方向明确无意义、重复、越界或被取消时直接终止，保留已写回事实与 findings；以回执确认停止。已完成的正常结束，不以 kill 代替完成，不反复纠偏。',
  ask_user:HUMAN_INPUT_RULES,
  steer_work: '使用结构化 correction 在原目标、原授权内调整方法（adjust_method）、缩减原验收项（stop_criteria）或引用已有事实（reuse_evidence）。criterion_indices 引用原 acceptance 的 0 起始索引。发现参数错误、方法不适配或重复失败时优先纠正原 Worker 的方法；不新增目标、验收项、资产范围或工具授权。重复纠偏不再提交，收尾或完成后禁止纠偏；明确无意义或重复的方向直接 kill_work。',
  todo_write: '保存跨轮依赖待办；有依赖的步骤仅在前置满足后下发。intent_id 可省略，填写时仅接受本任务意图节点，不能填目标或事实 ID；目标复核等待办把引用写在 content 中。',
  set_goals: '仅保存目标栏要求的最终结果，不从描述扩写、不把探索步骤当作目标。新任务 Goals 阶段须逐字提供 source_quote；Main 追加保持原有接口。成功返回即已保存。',
  set_constraints: CONSTRAINT_TOOL_DESCRIPTION,
  register_user_target: '登记用户明确授权的目标边界；不得从发现结果推断授权。',
  update_finding_report: '以读取的 evidence_version 保存报告；版本冲突先重读证据，成功返回才算保存。',
  get_finding: '读取漏洞、证据版本和证据引用，按 next_offset 续读完整内容。',
  get_finding_retest_context: '分页读取本次漏洞复测的固定快照、证据和范围，仅限当前漏洞。',
  record_finding_retest_result: '保存复测结论及证据：实际复现才 reproduced，证据充分才 fixed，否则 inconclusive；宿主负责更新原漏洞状态。',
  record_conversation_fact: '向当前绑定任务保存有来源的新事实及真实证据，未绑定任务不能写入。',
  report_conversation_finding: '向当前绑定任务提交已复现漏洞或补正；未绑定任务不能写入。'+FINDING_WRITE_GUIDANCE.replaceAll('report_finding','report_conversation_finding'),
};
const PREVIOUS_READ_CONTRACT_DESCRIPTIONS:Record<string,string> = {
  ...Object.fromEntries(['asset_get','read_tool_output','search_worker_traces','get_worker_trace','node_detail','get_finding'].map(name=>[name,TOOL_DESCRIPTIONS[name]!])),
  traffic_search:'按 URL 关键词检索当前任务已保存的 HTTP 流量；报告时可传 finding_id 校验漏洞归属并获取 evidence_version。返回证据引用，正文用 context_get 读取。不发起网络请求。',
};
Object.assign(TOOL_DESCRIPTIONS,{
  add_hint:HINT_DESCRIPTION,
  asset_get:'按 ids 和字段组读取资产；identity/fingerprint 默认返回，dns/params/auth/extra 按需选择。field 必须位于选中的 fields 中。deferred 字段按其 read 原样读取，分页按 next 原样续读；切换字段不能沿用父级 index/offset。任一项失败则调用标为失败，成功项保留，只重试失败项。',
  read_tool_output:'按 output_ref 和 UTF-16 offset 读取工具 JSON 原文；next_offset 为下一页偏移，未读取的内容不能当作已确认信息。',
  search_worker_traces:'按 query 检索 Worker 活动（不含思考），返回命中片段；next_cursor 填入 before_id，或直接使用 next 续页。完整正文用 get_worker_trace 按 step_id 读取。',
  get_worker_trace:'省略 step_ids 时列步骤摘要；带 step_ids 时仅取选中步骤正文，不含思考。列表用 next 续页，各步骤正文用各自 next 续读。include_output=true 返回最终输出原文，按 output_next 续读；正文偏移使用 UTF-16。',
  get_finding:'读取漏洞、证据版本和报告版本。按返回的 next 原样续读 Unicode 正文；版本变化按 read_options 从第一页重读，read_complete=true 才表示已读完当前版本。',
  node_detail:'读取授权节点的详情、来源和关联；payload_json 按 next_offset→offset（UTF-16）续读，边按 next_edge→after_edge，资产按 next_anchor_offset→anchor_offset 续页。',
});
export const PRE_CONVERGENCE_TOOL_DESCRIPTIONS:Record<string,string>={add_intent:TOOL_DESCRIPTIONS.add_intent!,prove_goal:TOOL_DESCRIPTIONS.prove_goal!};
// Exact active legacy text reviewed before this migration; arbitrary custom text stays untouched.
export const REVIEWED_CONVERGENCE_PROVE_GOAL='当你判断某个发现/事实证明了某个目标达成时调用：把证据节点连到目标节点，并标记目标 met。';
TOOL_DESCRIPTIONS.add_intent+=' '+CONVERGENCE_ADD_INTENT_HINT;
TOOL_DESCRIPTIONS.prove_goal=CONVERGENCE_PROVE_GOAL_HINT;
const PREVIOUS_INTENT_DESCRIPTION = '创建工作意图。summary 说明要做什么和目的，asset_ids 引用相关资产，parent_ids/contract.basis 引用已有事实。根据目标、依赖和证据决定工作粒度，可明确接口、参数、步骤及验收要求；contract 按需填写。实际调用并核对逐项成功回执才算派单；已有相同工作不重复提交，局部交叉先核对已有产出。';
const PREVIOUS_STEER_DESCRIPTION = '仅用结构化 correction 缩减原验收项（stop_criteria），或向原验收项引用已有事实（reuse_evidence）；criterion_indices 是原 acceptance 的 0 起始索引。禁止自由文本新任务、改变目标或新增前置问题。收尾或完成后禁止纠偏；无意义或重复的直接 kill_work。';
const PREVIOUS_STEER_CONTRACT = ' stop_criteria 不传 fact_ids；reuse_evidence 必须传 fact_ids。仅支持这两种结构化纠偏，不能追加自由文本方法或替换业务目标。目标变化先 kill_work 确认结束，再 add_intent(replaces_intent_id)，使用新会话。原授权和禁止事项仍有效。';
const PREVIOUS_FACT_DESCRIPTION = '保存新增事实，相关观察合并为同一结论。单条传 summary 等顶层字段；批量只传 facts 数组，不混用。asset_ids 仅列实际涉及资产，缺省不继承意图范围；scope 描述实际验证范围。核对逐项回执。';
export function effectiveToolDescription(name: string, code: string, stored?: unknown): { description: string; source: string } {
  if(name==='ask_user'&&stored==='缺少只有用户才能提供的必要信息时，用 ask_user 等待回答；手机号、验证码等标记 sensitive=true。仅询问当前方向需要的信息，回答不扩大授权。取消或过期代表未获得信息，不得猜测答案或无变化地重复追问；收尾后不得提问。')stored=undefined;
  if(['web_search','fetch_content','get_search_content'].includes(name)&&typeof stored==='string'&&stored.startsWith('pi-web-access '))stored=undefined;
  if(name==='steer_work'&&[PREVIOUS_STEER_DESCRIPTION,PREVIOUS_STEER_DESCRIPTION+PREVIOUS_STEER_CONTRACT].includes(String(stored)))stored=undefined;
  if(name==='add_intent'&&[PREVIOUS_INTENT_DESCRIPTION,PREVIOUS_INTENT_DESCRIPTION+' '+CONVERGENCE_ADD_INTENT_HINT].includes(String(stored)))stored=undefined;
  if(name==='add_intent'&&typeof stored==='string')stored=retireExplorationInstructions('add_intent',stored);
  if(name==='steer_work'&&stored==='给所属运行中 Worker 追加纠偏，PI 在工具回合边界交付；不扩大授权。')stored=undefined;
  // Exact known test placeholder only; preserve intentional custom descriptions.
  if(name==='record_fact'&&[previousIncremental.fact_description,describeToolContract('record_fact',previousIncremental.fact_description),PREVIOUS_FACT_DESCRIPTION,describeToolContract('record_fact',PREVIOUS_FACT_DESCRIPTION),'EDITED DESC','边发现边按结论写回，成功立即入图；同一结论的相关观察合并，不按请求拆节点。asset_ids 明确实际涉及资产，缺省不继承意图范围；scope 简述实际验证、未测和限制，observation_type 区分实测、推断、负面或未知。缺项仍保存但不计覆盖，evidence 保留真实证据。'].includes(String(stored)))stored=undefined;
  if(stored===PRE_CONVERGENCE_TOOL_DESCRIPTIONS[name] || name==='prove_goal'&&stored===REVIEWED_CONVERGENCE_PROVE_GOAL)stored=undefined;
  if(name==='report_finding'&&isPreviousFindingDescription(stored))stored=undefined;
  if(name==='report_conversation_finding'&&stored==='绑定任务的 Pentest 原子提交有证据的漏洞')stored=undefined;
  if(name==='context_get'&&[PREVIOUS_CONTEXT_GET_DESCRIPTION,PREVIOUS_CONTEXT_GET_DESCRIPTION+' 任一项失败则调用标为失败，成功项仍保留；长正文需选择 field，按 read_options 选择读取。'].includes(String(stored)))stored=undefined;
  if(name==='steer_work'&&stored===PREVIOUS_STEER_DESCRIPTION+' 仅同一目标内调整方法、复用证据或缩减剩余工作，不能替换业务目标。目标变化先 kill_work 确认结束，再 add_intent(replaces_intent_id)，使用新会话。原授权和禁止事项仍有效。')stored=undefined;
  if(Object.hasOwn(PREVIOUS_READ_CONTRACT_DESCRIPTIONS,name)&&stored===PREVIOUS_READ_CONTRACT_DESCRIPTIONS[name])stored=undefined;
  if(Object.hasOwn(PREVIOUS_REQUIRED_TOOL_CONTRACTS,name)&&stored===TOOL_DESCRIPTIONS[name]!+PREVIOUS_REQUIRED_TOOL_CONTRACTS[name]!)stored=undefined;
  stored=recognizedHistoricalDescription(name,stored);
  if(name==='set_constraints'&&stored==='保存用户明确的允许或禁止约束，写明具体目标。')return {description:CONSTRAINT_TOOL_DESCRIPTION,source:'builtin'};
  const priorPagedDefault = '按 items 批量读取引用。summary 只读索引，detail 读详情，output 读结果；field 选 JSON Pointer 字段。parents/members 每页最多 20 条；有 next_offset 时用 page_cursor 和 offset 读完本页，再用 next_cursor 翻页并重置 offset。沿用 version，冲突重新检索。';
  const priorDefaults:Record<string,string>={
    context_search:'检索授权节点及冷图原文；types 显式包含 activity 才查询 Worker 活动。返回摘要、稳定引用和快照游标；来源任务只读，按 next_cursor 续读。',
    context_get:'批量读取 items 中的 node:/activity: 引用。detail 读详情，output 读执行结果，parents 读上游，members 读摘要成员；field 选 JSON Pointer 字段，按返回的 Unicode next_offset 续读。版本冲突重新检索。',
    graph_overview:'读取有界态势摘要：目标、待执行和运行中意图、近期结果、覆盖及待办；详情按节点引用读取。',
    record_fact:'及时写回本意图的新事实或负面观察：summary 简述结论，evidence 保存真实证据，confidence 区分直接观察与推断。',
    report_finding:'提交本次已验证且可复现的漏洞和证据，写入探索图并连接资产。先 context_search 按 finding 类型 查重；疑似问题用事实记录。',
    steer_work:'给指定运行意图追加纠偏要求，在后续动作边界生效；不改变授权范围。',
  };
  const blackboardDefaults:Record<string,string>={record_fact:'Worker 暂存本意图的新事实或负面观察，最终 complete_intent 集中发布：summary 简述结论，evidence 保存真实证据，confidence 区分直接观察与推断。',report_finding:'提交本次已验证且可复现的漏洞和证据，Worker 先暂存，complete_intent 集中发布到探索图并连接资产。先 context_search 按 finding 类型 查重；疑似问题用事实记录。',checkpoint_intent:'阶段变化、连续操作或阻塞时保存当前意图进度、已尝试方法和下一步；进度不等于事实或完成。',complete_intent:'结束当前意图前保存逐项验收结果。criteria.index 从零开始，事实引用必须属于本意图；完整回答并有证据才 complete，否则 partial/blocked 并写 remaining。成功后停止操作。'};
  const retiredApprovalDefaults:Record<string,string>={"dispatch_intents": "请求宿主下发已有待执行意图，仅 Main 可用；不能绕过封禁或授权检查。", "insert_assets": "登记新资产及关系到资产图；登记不等于获准访问。探索结论使用 record_fact。", "set_constraints": "保存用户明确的允许或禁止约束，写明具体目标；约束不替代资产授权。"};
  const previous = stored===DIRECTION_PREVIOUS_TOOL_DESCRIPTIONS[name] || stored===PLANNER_RECALL_PREVIOUS[name] || name==='asset_search' && stored==='检索任务资产摘要，按 DSL 或未测条件分页' || name==='asset_get' && stored==='按资产 ID 和字段组读取详情' || name==='insert_assets' && stored==='登记新资产及关系到资产图，登记后可直接继续探索。探索结论使用 record_fact。' || stored===retiredApprovalDefaults[name] || name==='context_get' && stored===priorPagedDefault || stored===ARTEX_PREVIOUS_TOOL_DESCRIPTIONS[name] || stored===DIRECT_WRITE_PREVIOUS[name] || stored===priorDefaults[name] || stored===blackboardDefaults[name] || name === 'prove_goal' && stored === '用仍获授权的事实或漏洞证明目标；证据必须支持该目标，量化条件须核对实测值。';
  const description = describeToolContract(name, TOOL_DESCRIPTIONS[name] ?? code);
  if (typeof stored === 'string' && stored.trim() && stored !== description && stored !== LEGACY_TOOL_DESCRIPTIONS[name] && stored !== TOOL_DESCRIPTIONS[name] && !previous)
    return { description: mandatoryToolContract(name,normalizeGoalProofInstructions(stored)), source: 'custom' };
  return { description, source: 'builtin' };
}

const DIRECT_WRITE_PREVIOUS:Record<string,string> = {"record_fact": "结束前汇总本意图最新结论：summary 简述，detail 写细节，evidence 保留真实证据。Worker 先存私有稿，replace_node_id 可修订；complete_intent 最终选定后才发布，暂存不唤醒 Planner。", "report_finding": "保存本次已验证且可复现的漏洞证据。Worker 先存私有稿，replace_node_id 可更新；结束时经 complete_intent 选定发布，运行中不唤醒 Planner。先 context_search 按 finding 类型 查重，疑似问题用事实记录。"};

export async function migrateDirectWorkerToolDescriptions(db:Database) {
  const rows=(await db.query("SELECT key,description FROM tools WHERE system AND kind='builtin' AND key=ANY($1::text[])",[['record_fact','report_finding']])).rows;
  const previous:Record<string,string>={};
  for(const row of rows){
    const key=String(row.key),resolved=effectiveToolDescription(key,TOOL_DESCRIPTIONS[key]!,row.description);
    if(resolved.source==='builtin'&&row.description!==resolved.description){
      previous[key]=String(row.description);
      await db.query('UPDATE tools SET description=$2 WHERE key=$1',[key,resolved.description]);
    }
  }
  await db.platform().setSetting('pi_worker_direct_tool_descriptions_previous',JSON.stringify(previous));
}

/** Replace recognized built-in descriptions only; keep custom text and disabled bindings. */
export async function migrateRetiredApprovalToolDescriptions(db: Database) {
  const rows = (await db.query("SELECT key,description FROM tools WHERE system AND kind='builtin' AND key=ANY($1::text[])",
    [['dispatch_intents', 'insert_assets', 'set_constraints']])).rows;
  const previous: Record<string, string> = {};
  for (const row of rows) {
    const key = String(row.key), resolved = effectiveToolDescription(key, TOOL_DESCRIPTIONS[key]!, row.description);
    if (resolved.source !== 'builtin' || row.description === resolved.description) continue;
    previous[key] = String(row.description);
    await db.query('UPDATE tools SET description=$2 WHERE key=$1', [key, resolved.description]);
  }
  await db.platform().setSetting('pi_no_approvals_tool_descriptions_previous', JSON.stringify(previous));
}
