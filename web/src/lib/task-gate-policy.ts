export type TaskGateMode = "block" | "off" | "ask";
export const taskGateLabels: Record<TaskGateMode, string> = {
  block: "开启拦截",
  off: "关闭拦截",
  ask: "提问确认",
};
export const taskGateDescriptions: Record<TaskGateMode, string> = {
  block: "执行前检查规则并审查模型调用，危险操作或无法完成审查时直接拒绝。",
  off: "按创建任务时的选择关闭审计；即使全局开启，也不检查规则、不调用审查模型、不发起危险操作审批。工具授权仍然有效。",
  ask: "检测到危险操作时暂停本次调用，由你查看参数后批准或拒绝；超时不执行。",
};
