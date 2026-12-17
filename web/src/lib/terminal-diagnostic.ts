import type { Activity } from "./types";

const stoppedStates = new Set(["aborted", "cancelled", "canceled", "stopped", "interrupted"]);

export function toolCallState(use: Activity | undefined, result: Activity | undefined) {
  const receipt = result ?? use;
  if (receipt?.interrupted || stoppedStates.has(receipt?.metadata?.status ?? "")) return "stopped";
  if (result) return result.is_error ? "failed" : "completed";
  return use?.metadata?.status === "running" ? "running" : "unknown";
}

const initializationFailures: Record<string, Record<string, string>> = {
  set_constraints: {
    '约束缺少当前用户原文依据；source_quote 必须逐字来自当前用户输入，包含适用条件与例外，不能引用图谱或工具输出': '约束原文校验拦截',
  },
  set_goals: {
    '约束或资产保存错误尚未解决，不能提交目标并启动执行': '初始化前置校验未通过',
  },
  register_user_target: {
    'evidence 须引用目标或描述中的完整原句或独立目标地址行，保留条件和例外；原文的目标标题与地址相邻时也可一起引用': '目标原文校验拦截',
    'value 必须对应 evidence 中明确出现的精确主机、CIDR 或通配根域': '目标与原文不匹配',
  },
};

function toolDomainFailureLabel(toolName: string, text: string) {
  const initializationLabels = Object.hasOwn(initializationFailures, toolName) ? initializationFailures[toolName] : undefined;
  if (!initializationLabels && toolName !== 'context_get') return undefined;

  let result: { error?: string; items?: { error?: string; error_code?: string }[] } | undefined;
  try {
    result = JSON.parse(text);
  } catch {
    // Preview text can end mid-JSON. Leave classification to the generic label.
    return undefined;
  }
  if (typeof result?.error !== 'string') return undefined;
  if (initializationLabels) {
    return Object.hasOwn(initializationLabels, result.error) ? initializationLabels[result.error] : undefined;
  }
  if (!Array.isArray(result.items) || !result.items.length) return undefined;
  const failures = result.items.filter((item) => typeof item?.error === 'string');
  if (!failures.length) return undefined;
  if (failures.length < result.items.length) return `部分读取失败（${failures.length}/${result.items.length}）`;
  if (failures.every(({ error_code }) => error_code === 'READ_VIEW_UNAVAILABLE')) return '读取视图不适用';
  if (failures.every(({ error_code }) => error_code === 'READ_SELECTION_REQUIRED')) return '读取字段或坐标不匹配';
  if (failures.every(({ error }) => error === '节点不存在或不属于当前授权范围')) return '引用不存在或不可读';
  return '读取失败';
}

/** Classify known receipts without interpreting command stdout as host status. */
export function toolFailureLabel(result: Activity | undefined, toolName: string) {
  if (!result?.is_error) return undefined;
  const receipt = result.metadata?.tool_receipt;
  if (receipt?.outcome === 'argument_validation') return '参数校验未通过，未执行';
  if (receipt?.outcome === 'operation_uncertain') {
    if (receipt.phase === 'receipt_persistence') return '已返回，保存失败';
    if (receipt.phase === 'before_execution') return '执行前中断';
    return receipt.timeout ? '超时，结果待核对' : '回执缺失，结果待核对';
  }
  if (receipt?.outcome === 'timeout') return '执行超时，有回执';
  if (receipt?.outcome === 'steering_cancelled') return '纠偏取消';
  if (receipt?.outcome === 'edit_precondition_failed') return '编辑条件不满足，未写入';
  const text = result.detail || result.summary;
  if (/^本次工具调用在执行前被拦截，未执行。\r?\noperation:\d+ 的实际执行结果未知/.test(text)) return '此前结果待核对，本次未执行';
  if (/^调用在进入工具前中断，未开始执行。/.test(text)) return '执行前中断';
  if (text.startsWith(`Invalid arguments for tool "${toolName}":`) ||
      text.startsWith(`Validation failed for tool "${toolName}":`) ||
      /^arguments\.[\s\S]{1,160}；本次未执行[，。]/.test(text)) return '参数校验未通过';
  if (text === `Tool ${toolName} not found`) return '工具不可用';
  if (/^本次工具超时，未取得完整返回；此前请求或写入可能已经发生。\r?\noperation:\d+ 的实际执行结果未知/.test(text)) return '执行超时，结果未知';
  if (/^本次工具已返回，但平台未能保存返回结果；此前请求或写入可能已经发生。\r?\noperation:\d+ 的实际执行结果未知/.test(text)) return '返回保存失败';
  if (/^本次工具已进入执行阶段，但未保存完整返回；此前请求或写入可能已经发生。\r?\noperation:\d+ 的实际执行结果未知/.test(text)) {
    return '执行结果未知';
  }

  // Structured domain results put their error code before the error message.
  // Keep the raw result available and fall back to a generic error when its
  // source cannot be established from the receipt.
  if (toolName === 'http_request' && /^\{"error_code":"(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)","failure_phase":"(?:request|response_body)"/.test(text)) {
    return '传输失败';
  }
  if (toolName === 'get_finding' && (text.startsWith('{"code":"FINDING_REFERENCE_UNAVAILABLE",') ||
      text === '{"error":"漏洞不存在或未获当前任务授权"}')) return '记录不存在或不可读';
  if (toolName === 'get_finding' && text.startsWith('{"code":"FINDING_REFERENCE_IS_NODE",')) return '引用了图谱节点编号';
  if (toolName === 'get_finding' && text.startsWith('{"code":"FINDING_REFERENCE_AMBIGUOUS",')) return '记录引用不唯一';
  if (toolName === 'add_intent' && text.startsWith('{"error":"INTENT_RETRY_WORK_MISMATCH:')) return '重试校验未通过';
  if (toolName === 'report_finding' && text.startsWith('Worker 创建漏洞不接收 reproduction。')) return '参数与操作不匹配';
  if (toolName === 'report_finding' && text === '{"error":"流量不存在或不属于当前任务"}') return '证据引用无效';
  if (toolName === 'bash' && /(?:^|\n)Command exited with code -?\d+\s*$/.test(text)) return '命令非零退出';
  return toolDomainFailureLabel(toolName, text);
}

export function hasRejectedToolArguments(result: Activity | undefined, toolName: string) {
  if (!result?.is_error) return false;
  const text = result.detail ?? result.summary;
  return (text.startsWith(`Invalid arguments for tool "${toolName}":`) ||
    text.startsWith(`Validation failed for tool "${toolName}":`)) && text.includes('\n\nReceived arguments:\n');
}
