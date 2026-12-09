"use client";

import * as React from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
} from "@/components/ui/alert-dialog";
import { api } from "@/lib/api";
import type { Task } from "@/lib/types";

export function ExecutionModeControl({ task, onUpdated }: { task: Task; onUpdated: () => void }) {
  const [busy, setBusy] = React.useState(false);
  const submitting = React.useRef(false);
  const modeId = React.useId();
  const managed = (task.execution_mode ?? "managed") === "managed";
  const inactive = task.status !== "running" || task.paused || task.queued;
  async function change(mode: string) {
    if (submitting.current || (mode !== "managed" && mode !== "manual") || mode === (task.execution_mode ?? "managed"))
      return;
    submitting.current = true;
    setBusy(true);
    try {
      await api.setExecutionMode(task.id, mode);
      onUpdated();
      toast.success(
        mode === "manual"
          ? "已切换手工：Planner 自动规划已停止，意图等待选择下发"
          : inactive ? "已切换托管；恢复任务后开始自动规划" : "已切换托管：Planner 恢复自动规划与意图调度",
      );
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return <>
    <ToggleGroup className="goal-completion-control task-execution-mode" type="single" size="sm" spacing={0}
      value={managed ? "managed" : "manual"} onValueChange={(value) => void change(value)}
      disabled={busy || task.pause_pending} aria-busy={busy} aria-label="任务执行模式"
      aria-describedby={`${modeId}-description`}>
      <ToggleGroupItem value="manual" aria-label="手工模式" title="手工：由你或主 Agent 下发意图，Planner 不自动规划">手工</ToggleGroupItem>
      <ToggleGroupItem value="managed" aria-label="托管模式" title="托管：任务运行时由 Planner 自动规划与调度">托管</ToggleGroupItem>
    </ToggleGroup>
    <span id={`${modeId}-description`} className="sr-only">
      当前为{managed ? "托管模式" : "手工模式"}。切换不停止运行中的 Worker，也不恢复暂停或已结束的任务。
    </span>
  </>;
}

export function ExecutionControl({ task, onUpdated }: { task: Task; onUpdated: () => void }) {
  const [busy, setBusy] = React.useState(false);
  const [confirm, setConfirm] = React.useState(false);
  const submitting = React.useRef(false);
  async function finish() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      await api.controlTask(task.id, "finish");
      setConfirm(false);
      onUpdated();
      toast.success("任务已结束，已有产出已保留");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ExecutionModeControl task={task} onUpdated={onUpdated} />
      {!["done", "failed", "timeout"].includes(task.status) && (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirm(true)}>
          结束任务
        </Button>
      )}
      <AlertDialog
        open={confirm}
        onOpenChange={(value) => {
          if (!busy) setConfirm(value);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>结束任务？</AlertDialogTitle>
            <AlertDialogDescription>
              立即停止 Planner 和正在运行的
              Worker，不再领取新意图。会话、意图和已有产出均保留，未达成目标不会被标记为达成。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>返回</AlertDialogCancel>
            <Button disabled={busy} onClick={() => void finish()}>
              {busy ? "结束中…" : "确认结束"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
