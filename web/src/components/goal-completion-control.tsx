"use client";

import { Switch } from "@/components/ui/switch";
import { Field } from "@/components/ui/field";
import { InputGroupText } from "@/components/ui/input-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { GoalOperator } from "@/lib/types";

export function GoalCompletionControl({ value, onChange, disabled }: {
  value: GoalOperator;
  onChange: (value: GoalOperator) => void;
  disabled?: boolean;
}) {
  return (
    <Field orientation="horizontal" className="w-fit shrink-0" data-disabled={disabled || undefined}>
      <InputGroupText>AND</InputGroupText>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">
            <Switch checked={value === "OR"} disabled={disabled}
              aria-label="任一目标完成即可结束任务（OR）"
              onCheckedChange={(checked) => onChange(checked ? "OR" : "AND")} />
          </span>
        </TooltipTrigger>
        <TooltipContent side="top">AND：全部目标完成；OR：任一目标完成</TooltipContent>
      </Tooltip>
      <InputGroupText>OR</InputGroupText>
    </Field>
  );
}
