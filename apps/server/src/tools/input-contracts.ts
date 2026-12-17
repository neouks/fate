// Mandatory API contracts are shared by declarations and validation. They remain
// visible even when an administrator supplies custom business descriptions.
export const PREVIOUS_CONTEXT_ITEM_LIMIT_GUIDANCE = 'items[].max_chars 仅用于 node/activity/operation/session；output/attachment/traffic 禁止传此字段，使用原生分页并将 next_item 原样续读，偏移单位以 offset_unit 为准。';
export const CONTEXT_ITEM_LIMIT_GUIDANCE = 'items[].max_chars 对所有引用均可用，限制本页正文字符数（受批量总预算限制，二进制 Base64 至少返回一个编码单元）。页大小不改变偏移单位：图节点用 Unicode 字符，output/attachment 用 UTF-16，traffic 用字节；原样使用 next_item 续读，不自行换算 offset。';
export const RECORD_FACT_GUIDANCE = '统一传 facts 数组，单条也放入数组。每项必填非空 summary、evidence、observation_type 和 scope.tested/not_tested/limitations；detail 不能代替 summary。只提交新增结论，部分成功仅重试失败项，不补造缺失结论或证据。';
export const INTENT_RETRY_GUIDANCE = 'retry_of、retry_kind、retry_reason 必须一起提供，retry_reason 非空；retry_of 仅引用本任务同一工作。双方都有 contract.work 时按 resource/question_key/method_class/identity 和派单资产范围核对；任一方没有 work 时还可按规范化 summary 和相同资产范围匹配。先 context_get 读取旧意图，保留原工作身份与范围；不能通过改写 summary、补造 work 或删除 retry_of 绕过去重。transient_failure 仅适用于 blocked/exhausted/stopped；new_evidence 必须在 contract.basis 中提供新增或有效版本变化的事实依据。用户取消不可重试，活跃工作返回已有意图。';

export function intentRetryArgumentError(item: Record<string, unknown>, path: string): string | undefined {
  const fields = ['retry_of', 'retry_kind', 'retry_reason'];
  if (!fields.some(key => item[key] !== undefined)) return;
  if (!Number.isSafeInteger(item.retry_of) || Number(item.retry_of) <= 0)
    return `${path}retry_of 必须是本任务原意图的正整数 ID；retry_of、retry_kind、retry_reason 必须一起提供`;
  if (typeof item.retry_kind !== 'string' || !['new_evidence', 'transient_failure'].includes(item.retry_kind))
    return `${path}retry_kind 必须为 new_evidence 或 transient_failure；与 retry_of、retry_reason 一起提供`;
  if (typeof item.retry_reason !== 'string' || !item.retry_reason.trim() || item.retry_reason.length > 2000)
    return `${path}retry_reason 必须是 1–2000 字符的非空重试原因；与 retry_of、retry_kind 一起提供`;
}
