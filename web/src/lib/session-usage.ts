export function compactNumber(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}
/** Normalize transport errors without exposing server internals in the composer. */
export function sessionRequestError(error: unknown, feature: string): string {
  const status = error && typeof error === "object" && "status" in error ? Number(error.status) : 0;
  const message = error instanceof Error ? error.message : "";
  if (status === 404 && /^(not found|.*route.*not found)$/i.test(message)) {
    return `当前服务尚未提供${feature}接口，请更新并重启后端后重试。`;
  }
  if (status === 404) return `${feature}不可用：任务、会话或模型配置已不存在，请刷新页面。`;
  if (status === 400) return `${feature}请求无效，请刷新页面后重试。`;
  if (status === 401 || status === 403) return `${feature}访问被拒绝，请重新登录。`;
  if (status === 409) return message || `${feature}暂时忙碌，请稍后重试。`;
  return `${feature}读取或保存失败，请检查服务连接后重试。`;
}
