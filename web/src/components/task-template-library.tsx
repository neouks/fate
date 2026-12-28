"use client";

import { TemplateLibrary, type LibraryTemplate, type TemplateStorage } from "@/components/template-library";
import { api } from "@/lib/api";
import type { TaskTemplate } from "@/lib/types";

const toLibrary = ({ description, goal, ...row }: TaskTemplate): LibraryTemplate => ({ ...row, values: { description, goal } });
const storage: TemplateStorage = {
  list: signal => api.taskTemplates(signal).then(rows => rows.map(toLibrary)),
  create: ({ name, values }) => api.createTaskTemplate({ name, description: values.description, goal: values.goal }).then(toLibrary),
  update: (id, { name, values }) => api.updateTaskTemplate(id, { name, description: values.description, goal: values.goal }).then(toLibrary),
  remove: api.deleteTaskTemplate,
};
const fields = [
  { key: "description", label: "任务说明", limit: 16000, placeholder: "描述对象与背景" },
  { key: "goal", label: "验收目标", limit: 16000, placeholder: "说明期望达成的结果" },
];
export function TaskTemplateLibrary({ draftDescription, draftGoal, onApply, disabled = false }: {
  draftDescription: string;
  draftGoal: string;
  onApply: (value: Pick<TaskTemplate, "description" | "goal">) => void;
  disabled?: boolean;
}) {
  return <TemplateLibrary title="任务模板" description="新建模板，或选择已有模板编辑任务说明和验收目标。"
    applyDescription="点击模板直接填入任务说明和目标；草稿可独立编辑，不与模板保持关联。"
    panelClassName="task-template-panel"
    fields={fields} storage={storage} currentValues={{ description: draftDescription, goal: draftGoal }}
    disabled={disabled} onApply={values => onApply({ description: values.description, goal: values.goal })} />;
}
