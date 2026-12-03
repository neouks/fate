import type { Activity } from "./types";

const stoppedStates = new Set(["aborted", "cancelled", "canceled", "stopped", "interrupted"]);

export function toolCallState(use: Activity | undefined, result: Activity | undefined) {
  const receipt = result ?? use;
  if (receipt?.interrupted || stoppedStates.has(receipt?.metadata?.status ?? "")) return "stopped";
  if (result) return result.is_error ? "failed" : "completed";
  return use?.metadata?.status === "running" ? "running" : "unknown";
}

/** Classify known receipts without interpreting command stdout as host status. */
export function toolFailureLabel(result: Activity | undefined, toolName: string) {
  if (!result?.is_error) return undefined;
  const text = result.detail || result.summary;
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
  return undefined;
}

export function hasRejectedToolArguments(result: Activity | undefined, toolName: string) {
  if (!result?.is_error) return false;
  const text = result.detail ?? result.summary;
  return (text.startsWith(`Invalid arguments for tool "${toolName}":`) ||
    text.startsWith(`Validation failed for tool "${toolName}":`)) && text.includes('\n\nReceived arguments:\n');
}
