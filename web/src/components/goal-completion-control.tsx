"use client";

import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { GoalOperator } from "@/lib/types";

export function GoalCompletionControl({ value, onChange, disabled }: {
  value: GoalOperator;
  onChange: (value: GoalOperator) => void;
  disabled?: boolean;
}) {
  return (
    <Field>
      <FieldLabel>任务完成条件</FieldLabel>
      <ToggleGroup type="single" variant="outline" size="sm" value={value} disabled={disabled}
        aria-label="任务完成条件" onValueChange={(next) => { if (next === "AND" || next === "OR") onChange(next); }}>
        <ToggleGroupItem value="AND">AND · 全部完成</ToggleGroupItem>
        <ToggleGroupItem value="OR">OR · 任一完成</ToggleGroupItem>
      </ToggleGroup>
      <FieldDescription>
        {value === "AND" ? "全部目标通过证据验收后，任务才可结束。" : "任一目标通过证据验收后，任务即可结束，无需完成其余目标。"}
        此条件适用于本任务的全部目标。
      </FieldDescription>
    </Field>
  );
}
