"use client";

import * as React from "react";
import { toast } from "sonner";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Select, SelectValue, SelectTrigger, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel } from "@/components/ui/alert-dialog";
import { api } from "@/lib/api";
import type { Task } from "@/lib/types";

const states = [
  ["running", "运行中"], ["paused", "已暂停"], ["needs_attention", "待处理"],
  ["done", "已完成"], ["failed", "失败"], ["timeout", "超时"],
] as const;

export function TaskStatusControl({ task, disabled, onUpdated }: { task: Task; disabled?: boolean; onUpdated: () => void }) {
  const [pending, setPending] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const submitting = React.useRef(false);
  const trigger = React.useRef<HTMLButtonElement>(null);
  async function save() {
    if (!pending || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      const result = await api.setTaskStatus(task.id, pending);
      setPending(null);
      if (result.pause_pending) toast.info("暂停请求已提交，等待执行器退出");
      else if (pending === "running" && result.queued) toast.info("恢复请求已进入队列");
      else if (pending === "running" && result.execution_mode === "manual") toast.success("任务已恢复（手工模式）");
      else toast.success("任务状态已更新");
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      onUpdated();
      submitting.current = false;
      setBusy(false);
    }
  }
  const reopening = ["done", "failed", "timeout"].includes(task.status);
  const waitingForDispatch = task.status === "running" && task.execution_mode === "manual" && task.engine_mode === "idle" && task.in_flight === 0;
  return <>
    <Select value={task.status} onValueChange={setPending} disabled={busy}>
      <SelectTrigger className="task-status-control" ref={trigger} size="sm" aria-label="修改任务状态" title={waitingForDispatch ? "手工模式下暂无执行工作，可下发意图或切换托管" : task.status_reason || "修改任务状态"}>
        <SelectValue><StatusBadge className="task-status-label" domain="task" value={task.status} label={waitingForDispatch ? "等待下发" : undefined} dot /></SelectValue>
      </SelectTrigger>
      <SelectContent position="popper" align="end" onCloseAutoFocus={event => { if (pending) event.preventDefault(); }}><SelectGroup>
        {states.map(([value, label]) => <SelectItem key={value} value={value} disabled={value === task.status || (value !== "done" && (disabled || task.pause_pending))}>{label}</SelectItem>)}
      </SelectGroup></SelectContent>
    </Select>
    <AlertDialog open={pending !== null} onOpenChange={open => { if (!open && !busy) setPending(null); }}>
      <AlertDialogContent
        onOpenAutoFocus={event => { event.preventDefault(); (event.target as HTMLElement).focus(); }}
        onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus(); }}>
        <AlertDialogHeader>
          <AlertDialogTitle>将任务改为{states.find(([value]) => value === pending)?.[1]}？</AlertDialogTitle>
          <AlertDialogDescription>
            {pending === "running"
              ? reopening ? "任务将以手工模式重新运行，由你或 Main Agent 下发新意图。旧目标和证据保留，原超时计时重新开始。" : "恢复任务并保留当前执行模式。达到并发上限时进入队列。"
              : pending === "done" ? "直接将任务标记为已完成并停止当前执行，无需目标验收或报告。保留已有记录，未验证的目标不会被改为达成；之后仍可对话、生成报告或下发新意图。"
                : "停止当前执行并更新状态。会话、意图、事实和发现均保留，之后可恢复运行。"}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
          <Button disabled={busy} onClick={() => void save()}>{busy ? "保存中…" : "确认修改"}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>;
}
