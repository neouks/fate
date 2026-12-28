"use client";

import { useEffect, useId, useRef, useState } from "react";

import { CheckCheck, Circle, CircleCheck, CircleDot, CirclePause, CircleStop, ListTodo } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import type { PlannerTodo } from "@/lib/planner-todos";
import { cn } from "@/lib/utils";

const statuses = {
  pending: { label: "待办", icon: Circle },
  in_progress: { label: "进行中", icon: CircleDot },
  completed: { label: "已完成", icon: CircleCheck },
  finished: { label: "执行结束", icon: CircleCheck },
  stopped: { label: "已停止", icon: CircleStop },
  blocked: { label: "受阻", icon: CirclePause },
  not_continued: { label: "未继续", icon: CirclePause },
};
const reviewLabels = { continue: "继续", deferred: "暂缓", closed: "已关闭" };
const intentStateLabels: Record<string, string> = {
  open: "待执行",
  running: "执行中",
  done: "执行结束",
  stopped: "已停止",
  blocked: "受阻",
  exhausted: "预算耗尽",
};
const displayStatus = (todo: PlannerTodo) =>
  todo.status === "completed" ? "completed" : (todo.display_status ?? todo.status);

export function PlannerTodos({ todos, connected }: { todos: PlannerTodo[] | null; connected: boolean }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const pinned = useRef<boolean>(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const clearTimer = () => clearTimeout(timer.current);
  const changeOpen = (value: boolean) => {
    clearTimer();
    if (!value) pinned.current = false;
    setOpen(value);
  };
  const enter = (event: React.PointerEvent) => {
    if (event.pointerType === "touch") return;
    clearTimer();
    timer.current = setTimeout(() => setOpen(true), 150);
  };
  const leave = () => {
    clearTimer();
    if (!pinned.current)
      timer.current = setTimeout(() => {
        if (!panel.current?.contains(document.activeElement)) setOpen(false);
      }, 180);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  const completed = todos?.filter((todo) => todo.status === "completed").length ?? 0;
  const inProgress = todos?.filter((todo) => displayStatus(todo) === "in_progress").length ?? 0;
  const finished = todos?.filter((todo) => displayStatus(todo) === "finished").length ?? 0;

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverAnchor asChild>
        <Button
          variant="ghost"
          size="sm"
          className="planner-todos-trigger"
          aria-label="Planner 待办"
          aria-expanded={open}
          ref={trigger}
          aria-haspopup="dialog"
          aria-controls={open ? panelId : undefined}
          onPointerEnter={enter}
          onPointerLeave={leave}
          onClick={() => {
            if (pinned.current) changeOpen(false);
            else {
              clearTimer();
              pinned.current = true;
              setOpen(true);
              panel.current?.focus();
            }
          }}
        >
          <ListTodo data-icon="inline-start" />
          <span className="hidden sm:inline">待办</span>
          {!!todos?.length && (
            <span className="text-muted-foreground tabular-nums">
              {completed}/{todos.length}
            </span>
          )}
        </Button>
      </PopoverAnchor>
      <PopoverContent
        ref={panel}
        id={panelId}
        aria-label="Planner 待办详情"
        tabIndex={-1}
        align="end"
        side="bottom"
        sideOffset={8}
        collisionPadding={12}
        className="planner-todos-popover max-h-[min(75dvh,var(--radix-popover-content-available-height))] w-[min(64rem,calc(100vw-24px))] overflow-y-auto border p-4"
        onPointerEnter={enter}
        onPointerLeave={leave}
        onOpenAutoFocus={(event) => {
          if (!pinned.current) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={() => {
          if (panel.current?.contains(document.activeElement)) trigger.current?.focus();
        }}
        onInteractOutside={(event) => {
          if (trigger.current?.contains(event.target as Node)) event.preventDefault();
        }}
      >
        <header className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-medium">Planner 待办</h2>
          <p className="text-muted-foreground text-xs" aria-live="polite">
            {todos === null ? "正在同步待办…" : `已完成 ${completed}/${todos.length} · 进行中 ${inProgress}`}
            {finished > 0 && ` · 执行结束 ${finished}`}
            {!connected && " · 连接恢复后自动同步"}
          </p>
        </header>
        {!!todos?.length && (
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users must be able to scroll this bounded list.
          <section className="min-w-0" aria-label="Planner 待办列表" tabIndex={0}>
            <ul className="flex flex-col gap-0">
              {todos.map((todo, index) => {
                const displayed = displayStatus(todo);
                const status = statuses[displayed];
                const Icon = status.icon;
                return (
                  <li
                    key={`${todo.content}:${todos.slice(0, index).filter((item) => item.content === todo.content).length}`}
                    className="flex min-w-0 gap-3 border-b py-3 first:pt-0 last:border-0 last:pb-0"
                  >
                    <Icon
                      className={cn(
                        "mt-0.5 size-4 shrink-0",
                        displayed === "in_progress" ? "text-primary" : "text-muted-foreground",
                      )}
                      aria-hidden="true"
                    />
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <p
                        className={cn(
                          "whitespace-pre-wrap break-words [overflow-wrap:anywhere]",
                          displayed === "completed" && "text-muted-foreground line-through",
                        )}
                      >
                        {todo.content}
                      </p>
                      <div className="flex flex-wrap gap-1">
                        <Badge variant={displayed === "in_progress" ? "default" : "secondary"}>{status.label}</Badge>
                        {todo.status === "completed" && todo.linked_intent && (
                          <Badge variant="outline">
                            意图 #{todo.linked_intent.id} ·{" "}
                            {intentStateLabels[todo.linked_intent.state] ?? todo.linked_intent.state}
                          </Badge>
                        )}
                        {todo.review && <Badge variant="outline">{reviewLabels[todo.review.state]}</Badge>}
                      </div>
                      {displayed !== todo.status && (
                        <p className="text-muted-foreground text-xs">
                          {todo.linked_intent ? `意图 #${todo.linked_intent.id} · ` : "任务已结束 · "}
                          计划原状态：{statuses[todo.status].label}
                        </p>
                      )}
                      {todo.review && (
                        <details className="text-muted-foreground text-xs">
                          <summary className="cursor-pointer">复核依据与恢复条件</summary>
                          <dl className="mt-2 flex flex-col gap-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                            <dt>范围</dt>
                            <dd>{todo.review.scope}</dd>
                            <dt>原因</dt>
                            <dd>{todo.review.reason}</dd>
                            {todo.review.recovery && (
                              <>
                                <dt>恢复条件</dt>
                                <dd>{todo.review.recovery}</dd>
                              </>
                            )}
                            <dt>证据</dt>
                            <dd>{todo.review.basis.map((ref) => `#${ref.node_id} · v${ref.version}`).join("、")}</dd>
                          </dl>
                        </details>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
        {todos?.length === 0 && (
          <Empty className="p-2">
            <EmptyHeader>
              <EmptyTitle className="flex items-center gap-2">
                <CheckCheck className="size-4" />
                暂无待办
              </EmptyTitle>
              <EmptyDescription>Planner 保存计划后会显示在这里。</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </PopoverContent>
    </Popover>
  );
}
