"use client";

import { useMemo } from "react";
import { TemplateLibrary, type LibraryTemplate, type TemplateStorage } from "@/components/template-library";
import { api } from "@/lib/api";
import type { AgentPromptTemplate } from "@/lib/types";

const toLibrary = ({ template, ...row }: AgentPromptTemplate): LibraryTemplate => ({ ...row, values: { template } });
const fields = [{ key: "template", label: "提示词", limit: 128000, placeholder: "输入提示词，可保留当前 Agent 的变量占位符", monospace: true }];

export function AgentPromptTemplateLibrary({ agentKey, agentName, prompt, onApply }: {
  agentKey: string; agentName: string; prompt: string; onApply: (template: string) => void;
}) {
  const storage = useMemo<TemplateStorage>(() => ({
    list: signal => api.agentPromptTemplates(agentKey, signal).then(rows => rows.map(toLibrary)),
    create: ({ name, values }) => api.createAgentPromptTemplate(agentKey, { name, template: values.template }).then(toLibrary),
    update: (id, { name, values }) => api.updateAgentPromptTemplate(agentKey, id, { name, template: values.template }).then(toLibrary),
    remove: id => api.deleteAgentPromptTemplate(agentKey, id),
  }), [agentKey]);
  return <TemplateLibrary key={agentKey} title="提示词模板"
    description={`管理「${agentName}」的专属提示词模板，可保留变量占位符。`}
    applyDescription="点击模板填入下方编辑器，确认后点击「保存为新版本」生效。修改或删除模板不会改变已保存的 Agent 提示词。"
    fields={fields} storage={storage} currentValues={{ template: prompt }} onApply={values => onApply(values.template)} />;
}
