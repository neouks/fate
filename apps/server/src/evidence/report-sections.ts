export const REPORTER_SAVE_GUIDANCE = `用 update_finding_report 提交 report_sections、evidence_version 和 report_revision。description、discovery.vulnerability、discovery.asset 用精简、直接的自然语言描述；缺乏依据的思路省略，两项均无依据时提交 discovery: {}。优先复用 get_finding 中已有的证据及流量绑定；足以支持结论时不重复检索。仅修改报告文字时省略 reproduction，由平台保留已有步骤并读取已存流量组装报文，不要重复提交请求和响应。需要新增或调整步骤时保留原步骤 ID；引用已核对的真实 traffic_id，request/response 可传空字符串，由平台填入原始报文。只在依据不足时用已有流量检索与 context_get 按需核对，URL 命中不等于已证实漏洞。复现过程连续叙述；报告中的 HTTP 请求保留完整协议报文；响应保留真实状态行、Header 和足以证明结论的关键正文，无需完整输出响应 Body。报告展示以本协议为准，完整性校验针对保存的原始报文，不要求在报告正文重复全文。按步骤提供 response_excerpts，逐字摘录 traffic_id 对应 Body 中的关键字段、错误、返回结果；不能改写或拼造 JSON，不重复无关 HTML、大段列表或静态资源。调整片段时保留原步骤 ID 和 traffic_id，request/response 留空。未提供片段时平台仅显示有长度限制的正文预览，不把预览当作关键证据判断。原始完整报文由平台保存并提供下载；展示节选不等于采集截断，不设置 truncated=true。证据缺失、截断或非文本时如实说明并保留来源，不补造、不探测。请求与输出来自不同活动时，分别用 request_source_ref、response_source_ref 引用，保留同一操作步骤。JSON 日志按解析后的原文摘录，HTML 实体不得自行解码。保存校验失败时按错误指明的步骤和字段修正，保留实际报告正文，禁止提交测试描述、占位内容或缩减为无关步骤试写；保存返回 complete=true 才表示完整报告。complete=false 表示已保存待补证稿，按 issues 告知缺失步骤，避免把终端日志、节选或历史未确认流量当作完整报文。版本冲突先重读。`;

export const DISCOVERY_LABELS = { vulnerability: '漏洞发现思路', asset: '资产发现思路' } as const;
type DiscoveryKey = keyof typeof DISCOVERY_LABELS;
const discoveryKeys = Object.keys(DISCOVERY_LABELS) as DiscoveryKey[];
export type ReportDiscovery = Partial<Record<DiscoveryKey, string>>;
export interface ReportSections {
  description: string;
  impact: string[];
  remediation: string[];
  discovery?: ReportDiscovery;
}

const invalid = (message: string) => Object.assign(new Error(message), { statusCode: 400 });
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string');
export const remediationSchema = {
  type: 'array',
  minItems: 1,
  items: { type: 'string', pattern: '\\S' },
  description: '根据已确认的现象给出具体修复建议，通常 1–2 条。每条说明应修改的位置和措施；内部实现未知时，写明应落实的防护行为。',
};

// Reject stand-alone scaffold text, not genuine descriptions of a test system.
const placeholder = /^(?:(?:测试用?|示例|占位|test|sample|placeholder)(?:描述|说明|报告|内容|description|report|text)?|(?:影响|建议|修复建议)[一二三四五六七八九十\d]+|待填写|待补充|todo|tbd|xxx)[。.!！…\s]*$/iu;

export function reportSectionIssues(value:unknown):string[] {
  if(!isObject(value))return ['report_sections'];
  const fields:Array<[string,unknown]>=[['description',value.description]];
  for(const key of ['impact','remediation'] as const){
    if(!strings(value[key]))return [key];
    value[key].forEach((item,index)=>fields.push([`${key}[${index}]`,item]));
  }
  if(isObject(value.discovery))for(const [key,item] of Object.entries(value.discovery)){
    if(typeof item==='string'&&!item.trim())continue;
    fields.push([`discovery.${key}`,item]);
  }
  return fields.filter(([,item])=>typeof item!=='string'||!item.trim()||placeholder.test(item.trim())).map(([field])=>field);
}

export function reportSections(value: unknown, requireDiscovery = false): ReportSections {
  if (!isObject(value) || typeof value.description !== 'string' || !strings(value.impact) || !strings(value.remediation) ||
      Object.keys(value).some(key => !['description', 'impact', 'remediation', 'discovery'].includes(key))) {
    throw invalid('报告字段格式错误，需要 description、impact、remediation，可附 discovery');
  }
  const { description, impact, remediation, discovery } = value;
  if (remediation.length < remediationSchema.minItems) {
    throw invalid('report_sections.remediation 至少需要一条修复建议；未保存任何变更');
  }
  const issues=reportSectionIssues(value);
  if(issues.length)throw invalid(`报告包含空白或测试占位内容（${issues.join('、')}），请提交实际描述；未保存任何变更`);
  if (discovery === undefined) {
    if (requireDiscovery) throw invalid('需要 report_sections.discovery；两项均无依据时传空对象 {}');
    return { description, impact, remediation };
  }
  if (!isObject(discovery) || Object.entries(discovery).some(([key, content]) =>
    !Object.hasOwn(DISCOVERY_LABELS, key) || typeof content !== 'string')) {
    throw invalid('discovery 只接受文本字段 vulnerability、asset');
  }
  const summary = description.trim();
  const conciseDiscovery: ReportDiscovery = {};
  for (const key of discoveryKeys) {
    const content = ((discovery[key] as string | undefined) ?? '').trim();
    if (content) conciseDiscovery[key] = content;
  }
  if (!summary) throw invalid('漏洞描述不能为空');
  return { description: summary, impact, remediation, discovery: conciseDiscovery };
}

// Concision is a writing guideline; never truncate saved evidence or prose.
export function reportSectionsSchema(reporter: boolean) {
  return {
    type: 'object',
    properties: {
      description: { type: 'string', pattern: '\\S', description: reporter ? '精简、直接的自然语言，说明问题和实际影响' : '漏洞描述' },
      impact: { type: 'array', items: { type: 'string' }, description: '优先 1–2 条，每条一句，只写证据支持的影响' },
      remediation: remediationSchema,
      discovery: {
        type: 'object', additionalProperties: false,
        description: '缺少依据的思路省略，两项均无依据时提交 {}',
        properties: {
          vulnerability: { type: 'string', description: '用精简、直接的自然语言说明确认漏洞的关键观察' },
          asset: { type: 'string', description: '用精简、直接的自然语言说明定位资产的关键线索' },
        },
      },
    },
    required: ['description', 'impact', 'remediation', ...(reporter ? ['discovery'] : [])],
    additionalProperties: false,
  };
}
