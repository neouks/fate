/** Presentation only: keep stored outcomes and execution errors unchanged. */
export function executionControlLabel(reason?: string, status?: string): string | undefined {
  if (status && !["blocked", "paused", "stopped"].includes(status)) return undefined;
  switch (reason) {
    case "planner_terminated": return "Planner 已终止";
    case "intent_paused":
    case "task_paused": return "已暂停";
    case "basis_changed":
    case "basis_unavailable": return "等待重新规划";
    default:
      // Older receipts may have only the lifecycle status.
      if (!reason && status === "paused") return "已暂停";
      if (!reason && status === "stopped") return "已停止";
      return undefined;
  }
}
