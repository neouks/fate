"use client";

import * as React from "react";
import { BotIcon, HandIcon } from "lucide-react";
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

type ExecutionMode = NonNullable<Task["execution_mode"]>;

// The toolbar and settings dialog share one in-flight change.
export function useExecutionMode(task: Task | null, onSaved: (mode: ExecutionMode) => void) {
  const [pending, setPending] = React.useState<ExecutionMode | null>(null);
  const submitting = React.useRef(false);
  const current = task?.execution_mode ?? "managed";

  async function change(mode: ExecutionMode) {
    if (!task || submitting.current || task.pause_pending || mode === current) return;
    submitting.current = true;
    setPending(mode);
    try {
      const result = await api.setExecutionMode(task.id, mode);
      onSaved(result.execution_mode);
      const inactive = task.status !== "running" || task.paused || task.queued;
      toast.success(
        result.execution_mode === "manual"
          ? "已切换到手工模式，等待下发意图"
          : inactive ? "已切换到托管模式，任务恢复后开始自动规划" : "已切换到托管模式，Planner 将自动规划与调度",
      );
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      submitting.current = false;
      setPending(null);
    }
  }

  return { mode: pending ?? current, pending, disabled: !task || !!task.pause_pending, change };
}

export function ExecutionModeControl({ mode, pending, disabled, change }: ReturnType<typeof useExecutionMode>) {
  const description = React.useId();
  const busy = pending !== null;
  return (
    <>
      <ToggleGroup
        className="task-execution-mode"
        type="single"
        size="sm"
        spacing={1}
        value={mode}
        data-mode={mode}
        disabled={disabled}
        aria-busy={busy}
        aria-label="任务执行模式"
        aria-describedby={description}
        onValueChange={(value) => {
          if (!busy && (value === "manual" || value === "managed")) void change(value);
        }}
      >
        <ToggleGroupItem value="manual" aria-label="手工模式" aria-disabled={disabled || busy}
          title="由你或 Main Agent 下发意图，Planner 不自动规划">
          <HandIcon aria-hidden="true" />
          手工
        </ToggleGroupItem>
        <ToggleGroupItem value="managed" aria-label="托管模式" aria-disabled={disabled || busy}
          title="任务运行时由 Planner 自动规划与调度">
          <BotIcon aria-hidden="true" />
          托管
        </ToggleGroupItem>
      </ToggleGroup>
      <span id={description} className="sr-only">
        切换不停止运行中的 Worker，也不恢复暂停或已结束的任务。
      </span>
    </>
  );
}

export function ExecutionControl({ task, onUpdated, modeControl }: {
  task: Task; onUpdated: () => void; modeControl: React.ReactNode;
}) {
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
      {modeControl}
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
