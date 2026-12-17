export type TaskGateMode = "block" | "off" | "ask";
export const taskGateLabels: Record<TaskGateMode, string> = {
  block: "开启拦截",
  off: "关闭拦截",
  ask: "提问确认",
};
export const taskGateDescriptions: Record<TaskGateMode, string> = {
  block: "命令或工具操作命中规则时，只拒绝本次调用。未命中时按全局设置决定是否进行模型审查。",
  off: "按创建任务时的选择关闭审计；即使全局开启，也不检查规则、不调用审查模型、不发起危险操作审批。工具授权仍然有效。",
  ask: "命中规则或已启用的模型审查提示风险时，只暂停本次调用等待确认。拒绝或超时后该操作不执行。",
};
