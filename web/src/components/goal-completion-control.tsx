"use client";

import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { GoalOperator } from "@/lib/types";
import { cn } from "@/lib/utils";

export function GoalCompletionControl({ value, onChange, disabled }: {
  value: GoalOperator;
  onChange: (value: GoalOperator) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex shrink-0 items-center gap-2 text-xs" data-disabled={disabled || undefined}>
      <span className={cn(value === "AND" ? "text-foreground" : "text-muted-foreground")}>AND</span>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">
            <Switch size="sm" checked={value === "OR"} disabled={disabled}
              aria-label="任一目标完成即可结束任务（OR）"
              onCheckedChange={(checked) => onChange(checked ? "OR" : "AND")} />
          </span>
        </TooltipTrigger>
        <TooltipContent side="top">AND：全部目标完成；OR：任一目标完成</TooltipContent>
      </Tooltip>
      <span className={cn(value === "OR" ? "text-foreground" : "text-muted-foreground")}>OR</span>
    </div>
  );
}
