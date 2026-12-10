"use client";

import type { ReactElement } from "react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

type CallContext = {
  task_id?: number | null;
  conversation_id?: number | null;
  task_name?: string | null;
  conversation_title?: string | null;
};

export function CallContextHint({ call, children }: { call: CallContext; children: ReactElement }) {
  if (!call.task_id && !call.conversation_id) return children;

  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent className="max-w-[min(36rem,calc(100vw-2rem))]">
        <span className="flex min-w-0 flex-col gap-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
          {(Boolean(call.task_id) || Boolean(call.task_name)) && (
            <span>任务：{call.task_name?.trim() || "名称不可用"}</span>
          )}
          {call.conversation_id && <span>会话：{call.conversation_title?.trim() || "名称不可用"}</span>}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}
