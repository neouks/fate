"use client";

import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { GoalOperator } from "@/lib/types";

export function GoalCompletionControl({
  value,
  onChange,
  disabled,
}: {
  value: GoalOperator;
  onChange: (value: GoalOperator) => void;
  disabled?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <ToggleGroup
          type="single"
          variant="default"
          size="sm"
          spacing={1}
          className="goal-completion-control shrink-0"
          value={value}
          onValueChange={(next) => {
            if (next === "AND" || next === "OR") onChange(next);
          }}
          disabled={disabled}
          aria-label="目标完成条件"
        >
          <ToggleGroupItem value="AND" aria-label="AND：全部目标完成">
            AND
          </ToggleGroupItem>
          <ToggleGroupItem value="OR" aria-label="OR：任一目标完成">
            OR
          </ToggleGroupItem>
        </ToggleGroup>
      </TooltipTrigger>
      <TooltipContent side="top">AND：全部目标完成；OR：任一目标完成</TooltipContent>
    </Tooltip>
  );
}
