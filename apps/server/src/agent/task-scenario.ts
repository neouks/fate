import {isIP} from 'node:net';

export const AUTO_SCENARIOS = ['breadth', 'depth', 'default'] as const;
export type AutoScenario = typeof AUTO_SCENARIOS[number];
export const REPORT_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type ReportSeverity = typeof REPORT_SEVERITIES[number];

export function autoTargetScope(value: string): {kind:'subdomain'|'ip';value:string} {
  const address=value.trim();
  if(!address || address.length>2048 || /[\s\x00-\x1f]/.test(address) ||
    /^(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/.test(address) || /^\[[\da-f:]+\]\/\d{1,3}$/i.test(address))
    throw Object.assign(new Error('请提供有效的目标地址'),{statusCode:400});
  let parsed: URL;
  try { parsed=new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(address)?address:`https://${address}`); }
  catch { throw Object.assign(new Error('请提供有效的目标地址'),{statusCode:400}); }
  const host=parsed.hostname.replace(/^\[|\]$/g,'').toLowerCase();
  if(!['http:','https:'].includes(parsed.protocol) || parsed.username || parsed.password || !host ||
    (!isIP(host) && !/^[a-z\d-]+(?:\.[a-z\d-]+)*$/.test(host)))
    throw Object.assign(new Error('请提供 HTTP(S) 地址、域名或 IP 地址'),{statusCode:400});
  return {kind:isIP(host)?'ip':'subdomain',value:host};
}

export function parseAutoScenario(value: unknown): AutoScenario | null {
  if (value == null || value === 'manual') return null;
  if (AUTO_SCENARIOS.includes(value as AutoScenario)) return value as AutoScenario;
  throw Object.assign(new Error('无效的自动场景'), {statusCode: 400});
}

export function parseReportSeverities(value: unknown): ReportSeverity[] {
  if (value === undefined) return [...REPORT_SEVERITIES];
  if (!Array.isArray(value) || value.length === 0 || value.some(item => !REPORT_SEVERITIES.includes(item)))
    throw Object.assign(new Error('请至少选择一个有效的上报严重性'), {statusCode: 400});
  return [...new Set(value)] as ReportSeverity[];
}

export function scenarioInstructions(scenario: AutoScenario, severities: readonly ReportSeverity[]): string {
  const base = `【自动场景】当前任务只指定了目标地址。不要创建或证明用户目标，也不要调用 set_goals 或 prove_goal。仅在实际工具授权和任务范围内工作。只将严重性属于 ${severities.join('、')} 的已确认问题登记为 finding，其他观察可用 fact 保存。检查是否有仍在执行的意图以及有依据的新方向。确实没有可继续的方向，且已总结发现和未覆盖范围时，调用 complete_auto_task 提交结束决定。不能仅因一次失败或阴性结果提前收尾。`;
  if (scenario === 'breadth') return base + '\n【广度优先】优先覆盖有依据的不同入口与问题类别，目标是增加彼此独立且可复现的问题数量。避免在单一方向无证据地反复尝试。';
  if (scenario === 'depth') return base + '\n【深度优先】优先验证可能造成更严重影响的方向，充分核对触发条件、影响和证据，再扩展其他方向。';
  return base + '\n【默认场景】不存在预设的完成目标。由你结合已覆盖范围、发现质量、剩余合理方向与执行条件自主判断何时结束。';
}
