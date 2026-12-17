import {INTENT_GRANULARITY_GUIDANCE} from './intent-granularity.js';
import {CONTEXT_ITEM_LIMIT_GUIDANCE,PREVIOUS_CONTEXT_ITEM_LIMIT_GUIDANCE,RECORD_FACT_GUIDANCE,INTENT_RETRY_GUIDANCE} from '../tools/input-contracts.js';
import { WORKER_FINDING_BRIEF, FINDING_WRITE_GUIDANCE } from './finding-write-policy.js';
import { REPORTER_SAVE_GUIDANCE } from '../evidence/report-sections.js';
import {GOAL_PROOF_PROTOCOL} from './goal-proof-policy.js';

/** Exact shipped text from ARTEX agent/tools.go:setConstraints. No fuzzy matching:
 * edited descriptions remain user configuration. */
export const ARTEX_CONSTRAINT_DESCRIPTION =
  '给【本任务】新增操作约束,用来框定探索边界:type=allow(允许做的操作)或 deny(禁止做的操作)。\n'+
  '约束=对『可以/不可以做哪些操作』的规定(如『仅测当前端口,不扫其他端口』『禁止对生产库做写操作』『只允许被动侦察』),不是目标、也不是攻击步骤。\n'+
  '★优先批量:多条放进 constraints 数组一次提交,返回 ids 与之等长同序(失败项 id=0,详情见 errors)。单条则省略 constraints 直接给顶层 text/type。\n'+
  '只登记任务目标/描述里【明确写出】的约束,不要臆造;拿不准类型时用 deny(更保守)。';
export const ARTEX_INTENT_DESCRIPTION = "生成【探索方向】写入 frontier，并连入探索链路。意图是开放的探索方向，不是固定类型——用 summary 一句话自由描述要探索/验证/利用什么。\n主 Agent 成功下发后结束本轮，Worker 自动回传总结，不轮询等待。Planner 对未审批候选本轮跳过；主 Agent 可明确下发待审批资产方向，但封禁和撤回仍拒绝。未知候选先批量 check_target_access。★优先批量：一轮筛出的多个新方向放进 intents 数组一次提交（最多 4 条，比逐条调用省往返）。返回 ids 数组，与 intents 等长同序（失败项 id=0，详情见 errors；已存在的活跃同方向见 duplicates）。单条则省略 intents 直接给顶层 summary。";
const previousConstraintDescription = '保存用户明确的操作要求，text/source_quote 必须为任务原文或本轮用户消息中的完整段落，保留例外和原有语气。不能把目标 URL 改写成仅限该地址；allow 不默认排他。';

export const PREVIOUS_TRAFFIC_SEARCH_DESCRIPTION="查询记录代理已抓取的目标流量（必须指定 host；支持裸主机、主机:端口或完整 URL，可再按 URL 子串或正文关键词过滤）。指定端口时只返回该服务的流量，避免同一 IP 的不同端口串包。body_contains 会在已抓取的请求/响应头与正文中做全文搜索，支持任意子串和中文（至少 3 个字符）。仅返回极轻量索引(id/method/url/status/resp_len)，不含响应内容；结果非空后必须用 traffic_get 逐条核实请求/响应，再把确实支持当前漏洞的 ID 交给 bind_finding_traffic。默认只返回 3 条、每页最多 10 条；结果多时用 page 翻页。";

export function recognizedHistoricalDescription(name:string,stored:unknown):unknown {
  if(name==='traffic_search'&&stored===PREVIOUS_TRAFFIC_SEARCH_DESCRIPTION)return undefined;
  if(name==='add_intent'&&stored===ARTEX_INTENT_DESCRIPTION)return undefined;
  return name==='set_constraints'&&[ARTEX_CONSTRAINT_DESCRIPTION,previousConstraintDescription].includes(stored as string)?undefined:stored;
}

/** These are built-in capability hints, not edits to the user's prompt or text. */
export function roleToolDescription(name:string,resolved:{description:string;source:string},role:string):string {
  if (resolved.source !== 'builtin') return resolved.description;
  if (name==='report_finding' && role==='worker') return WORKER_FINDING_BRIEF+' '+FINDING_WRITE_GUIDANCE;
  if (name==='record_fact' && role==='pentest') return resolved.description+' 仅向当前绑定任务保存事实；未绑定任务不能写入。';
  if (name==='report_finding' && role==='pentest') return resolved.description+' 仅向当前绑定任务提交已复现漏洞或补正；未绑定任务不能写入。';
  if (name==='add_hint' && role==='auto') return resolved.description+' 必须传目标任务的 task_id。';
  if (name==='get_finding' && role==='reporter') return resolved.description+' content 为分页 JSON，含原始 evidence、reproduction 和 traffic_evidence 流量绑定；按 next_offset 读完后合并理解。已生成且可由结构化字段精确还原的重复 report 不再返回；其他历史报告保留。';
  if (name === 'update_finding_report') return resolved.description + (role === 'reporter'
    ? ' ' + REPORTER_SAVE_GUIDANCE : ' 提交 report_sections 或兼容的非空 report。');
  if (name==='context_get') return mandatoryToolContract(name,
    '批量读取授权引用。summary=索引，detail=详情，output=结果，parents=上游，members=冷图成员。来源任务只读。'+
    (role==='planner'?' session: 原文用 field=/content。':''));
  let description = resolved.description;
  if (role !== 'planner' && name === 'context_search')
    description = description.replace(' Planner 可用 source=planner_session 检索本任务历史规划原文；历史不能代替实时图查询。','');
  return description;
}

/** Exact previously shipped suffixes, also used to recognize stored defaults. */
export const PREVIOUS_REQUIRED_TOOL_CONTRACTS:Record<string,string> = {
  add_intent: ' 目标变化先 kill_work 确认旧意图结束，再在新项填写 replaces_intent_id；不能通过 steer_work 在旧会话更换目标。统一传 1–4 项 intents，单条也放入数组，每项各填非空 summary。parent_ids 仅限本任务；直接来源任务用 contract.basis 的 node_id 和实际内容版本。',
  context_get: ' 首次省略 field 返回整个视图 JSON 的有界分页；将返回的 next_item 原样放入 items 续读，不只复制 offset。切换字段或版本时按 read_options 从 offset=0 重读，不混用坐标。version 可选，只使用返回的实际版本，不猜测。任一项失败则调用标为失败，成功项仍保留，只重试失败项。',
};

const previousReadPagingGuidance = '省略 field 或 field="" 始终读取整个视图 JSON，包括 offset>0 的续页；显式非空 field 只读取该字段。将返回的 next_item 原样放入 items 续读，保留字段、版本及游标。切换字段或版本时按 read_options 从 offset=0 重读，不混用坐标。证据引用按返回的 offset_unit 解释偏移。version 可选，只使用返回的实际版本，不猜测。任一项失败则调用标为失败，成功项仍保留，只重试失败项。';

export const CONTEXT_READ_PAGING_GUIDANCE = '首次读节点只填 ref，省略 version；0 是真实版本，不跨引用复用。省略 field 或 field="" 读取整个视图，非空 field 只读该字段。节点详情首页若返回 version_changed，旧版本未读，当前版本首页在 current_page。续读将对应页的 next_item 原样放入 items，切换字段或版本按 read_options 从头读。traffic:ID 只返回 traffic_index，未读报文；读取报文直接复制 request_ref 或 response_ref。任一项失败则调用标为失败，成功项仍保留，只重试失败项。';

/** Runtime requirements cannot be replaced by editable business guidance. */
export function mandatoryToolContract(name: string, description: string): string {
  if(name==='record_fact'){
    description=description.replace('单条传 summary 等顶层字段；独立结论批量只传 facts 数组，不混用。','').replace('单条传 summary 等顶层字段；批量只传 facts 数组，不混用。','');
    return description.includes(RECORD_FACT_GUIDANCE)?description:description+' '+RECORD_FACT_GUIDANCE;
  }
  if(name==='prove_goal')return description.includes(GOAL_PROOF_PROTOCOL)?description:description+' '+GOAL_PROOF_PROTOCOL;
  if(name==='todo_write'){
    const previous='只改待办状态时优先传 updates:[{index,status}] 与 version（当前态势的 todos_version 或上次写入回执 version），其余条目保持不变；下标从 0 开始。修改内容或 review 时传完整 todos，不能与 updates/version 混用。每个完整条目必须提供 content 和 status，不猜测缺失状态。';
    description=description.replace(previous,'').trim();
    const guidance='所有写入必须传 version（当前态势的 todos_version 或上次写入回执 version），包括首次创建和完整替换。只改状态优先传 updates:[{index,status}]，下标从 0 开始，其余条目保持不变；修改内容或 review 时传完整 todos。todos 与 updates 互斥。版本冲突先用 graph_overview(view=todos) 重读完整原文，再合并修改；recent 的待办仅为摘要。每个完整条目必须提供 content 和 status，不猜测缺失状态。';
    return description.includes(guidance)?description:description+' '+guidance;
  }
  if(name==='steer_work'){
    const guidance='纠偏提交后立即取消当前模型或工具调用，确认停止后在原会话应用；不等待回合自然结束，不重放已完成操作。';
    description=description.replaceAll('运行中纠偏（不打断）','立即中断并纠偏');
    return description.includes(guidance)?description:description+' '+guidance;
  }
  if(['graph_overview','list_findings','traffic_search','asset_search'].includes(name)){
    const guidance='可选 asset_id 包含资产及下属服务/接口（主机同 host，服务同协议/端口，接口精确，不自动含子域或同 IP 站点）；未指定时优先当前资产，scope=task 显式扩展到任务范围，空结果不能证明不存在。';
    if(!description.includes(guidance))description+=' '+guidance;
  }
  if(name==='context_get'){
    description=description.replace(PREVIOUS_CONTEXT_ITEM_LIMIT_GUIDANCE,'').replace('offset 使用 Unicode 字符坐标。','offset 单位以 offset_unit 为准。');
    const guidance='asset_id 可选，items.asset_id 可覆盖批量默认值；用于校验节点、活动、操作、流量或工具输出的资产关联。已知跨资产依赖直接按 ref 读取；附件和原始会话没有可靠资产归属，不传 asset_id。';
    if(!description.includes(guidance))description+=' '+guidance;
  }
  const contract = name === 'context_get' ? CONTEXT_ITEM_LIMIT_GUIDANCE : name === 'add_intent' ? INTENT_RETRY_GUIDANCE : undefined;
  if(!contract)return description;
  // Replace only the exact shipped suffix; retain user-authored business guidance.
  if(name==='context_get')description=description
    .replace(PREVIOUS_REQUIRED_TOOL_CONTRACTS.context_get!.trim(),CONTEXT_READ_PAGING_GUIDANCE)
    .replace(previousReadPagingGuidance,CONTEXT_READ_PAGING_GUIDANCE);
  const paging=name==='context_get'?CONTEXT_READ_PAGING_GUIDANCE:PREVIOUS_REQUIRED_TOOL_CONTRACTS[name]!.trim();
  for(const part of [paging,contract,...(name==='add_intent'?[INTENT_GRANULARITY_GUIDANCE]:[])])
    if(!description.includes(part))description+=' '+part;
  return description;
}

/** Shared by the tool catalog and role-specific declarations. */
export function describeToolContract(name: string, description: string): string {
  description = mandatoryToolContract(name, description);
  if (name === 'asset_search') return description + ' DSL 可用 tested==true 或 tested==false 筛选任务覆盖状态，与 untested 共享角色权限及覆盖度开关。';
  if (name === 'prove_goal') return description + ' 每次只证明一项目标，引用已有事实或发现，由 note 说明依据；不生成额外报告。以 met/completion_satisfied 回执为准；AND 全部目标、OR 任一目标完成即可。';
  if (name === 'dispatch_intents') return description + ' 提交非空 intent_ids；仅用户明确要求批量下发时传 all_open: true。';
  if (name === 'record_fact') return description.replaceAll('缺项仍保存但不计覆盖','缺少资产关联不计覆盖').replaceAll('缺少资产或 scope 时仍保存但不计覆盖','缺少资产关联不计覆盖')
    + ' 未知条件如实标未知，summary 不得超出已测条件。confirmed 仅表示报告保存，不代表宿主核实语义。不得提交历史压缩占位符或猜测编号。批量逐项核对回执。';
  if (name === 'steer_work') return description + ' stop_criteria 不传 fact_ids；reuse_evidence 必须传 fact_ids。adjust_method 必须传 method 和 reason、不传 fact_ids，仅在原目标、原验收项和原授权内调整方法；说明已观察到的失败或重复尝试。不能新增目标、验收项、资产范围或工具授权；相同纠偏不重复发送，收尾或完成后不再追加。目标变化先 kill_work 确认结束，再 add_intent(replaces_intent_id)，使用新会话。原授权和禁止事项仍有效。';
  if (name === 'kill_work') return description + ' 支持等待中或运行中意图；核对返回 state，停止失败不得下发替代意图，不能绕过用户暂停或取消。';
  if (name === 'insert_assets') return description + ' 整批失败返回工具错误，部分成功只重试失败项。';
  if (name === 'register_user_target') return description + ' evidence 引用完整原句或独立目标地址行。精确域名用 subdomain；root_domain 仅用于原文明确的通配根域。';
  if (name === 'context_search') return description + ' source=operations/needs 支持可选 asset_id 和 scope，不支持图谱筛选 q/types/state/match/topic/observation_type。默认按当前资产查图；跨资产用 asset_id 或 scope=task，未命中不能证明不存在。';
  return description;
}

export function roleToolParameters(name:string,parameters:Record<string,unknown>,role:string):Record<string,unknown> {
  if(role==='planner'||!['context_search','context_get'].includes(name))return parameters;
  const result=structuredClone(parameters) as any;
  if(name==='context_search'&&result.properties?.source){
    delete result.properties.roles;
    delete result.properties.include_content;
    const source=result.properties.source;
    if(Array.isArray(source.enum))source.enum=source.enum.filter((value:string)=>value!=='planner_session');
    if(typeof source.description==='string')source.description=source.description.replace('；planner_session 召回规划历史','');
  }
  if(name==='context_get'){
    const ref=result.properties?.items?.items?.properties?.ref;
    if(typeof ref?.pattern==='string')ref.pattern=ref.pattern.replace('session:[a-zA-Z0-9_-]+|','');
  }
  return result;
}
