export const REPORTER_SAVE_GUIDANCE = `先用 get_finding 读取完整分页材料并取得 evidence_version、report_revision，再用 update_finding_report 保存。report_sections.description 接收按 Reporter 提示词撰写的 Markdown 全文，impact:[]、remediation:[]、discovery:{}，避免把同一正文重复拆入这些字段；reproduction 可省略以保留已有步骤。工具会保留已有复现步骤并展开已存流量。需要调整步骤时保留原步骤 ID，使用已核对的 traffic_id 或原始证据引用，不补造。版本冲突先重读，成功回执才算保存。`;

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

export function reportSections(value: unknown, requireDiscovery = false): ReportSections {
  if (!isObject(value) || typeof value.description !== 'string' || !strings(value.impact) || !strings(value.remediation) ||
      Object.keys(value).some(key => !['description', 'impact', 'remediation', 'discovery'].includes(key))) {
    throw invalid('报告字段格式错误，需要 description、impact、remediation，可附 discovery');
  }
  const { description, impact, remediation, discovery } = value;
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
      description: { type: 'string', pattern: '\\S', description: reporter ? '按 Reporter 提示词撰写的 Markdown 全文' : '漏洞描述' },
      impact: { type: 'array', items: { type: 'string' }, description: reporter ? '全文已放 description 时传空数组' : '优先 1–2 条，每条一句，只写证据支持的影响' },
      remediation: { type: 'array', items: { type: 'string' }, description: reporter ? '全文已放 description 时传空数组' : '优先 1–2 条，每条一句，直接说明怎么修' },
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
