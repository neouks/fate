import { CirclePauseIcon, CircleStopIcon } from "lucide-react";

const paused = {
  label: "已暂停",
  icon: CirclePauseIcon,
  variant: "warning",
  text: "text-(--status-warning)",
  background: "bg-(--status-warning)/10",
} as const;

const plannerEnded = {
  label: "已结束（Planner 终止）",
  icon: CircleStopIcon,
  variant: "notice",
  text: "text-(--status-info)",
  background: "bg-(--status-info)/10",
} as const;

/** Presentation only: keep stored outcomes and execution errors unchanged. */
export function executionControl(reason?: string, status?: string) {
  if (status && !["blocked", "paused", "stopped"].includes(status)) return undefined;
  switch (reason) {
    case "planner_terminated": return status === "paused" ? paused : plannerEnded;
    case "intent_paused":
    case "task_paused": return paused;
    case "basis_changed":
    case "basis_unavailable": return { ...paused, label: "等待重新规划" };
    default:
      // Older receipts may have only the lifecycle status.
      if (!reason && status === "paused") return paused;
      if (!reason && status === "stopped") return { ...paused, label: "已停止" };
      return undefined;
  }
}
