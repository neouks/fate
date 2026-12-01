import type { AgentToolAccess, AgentToolAccessPatch } from "@/lib/types";

type Tool = AgentToolAccess["tools"][number];
export type Capability = "web_search" | "interactive_shell";
const groups: Array<{ id: string; name: string; capability?: Capability; tools: Record<string, string> }> = [
  {
    id: "files",
    name: "文件与代码",
    tools: {
      read: "读取文件",
      write: "写入文件",
      edit: "编辑文件",
      grep: "搜索文件内容",
      find: "查找文件",
      ls: "列出目录",
    },
  },
  { id: "terminal", name: "命令与终端", tools: { bash: "执行命令" } },
  {
    id: "shell",
    name: "交互式终端",
    capability: "interactive_shell",
    tools: {
      shell_open: "打开终端",
      shell_send: "发送终端输入",
      shell_read: "读取终端输出",
      shell_close: "关闭终端",
      shell_list: "列出终端会话",
    },
  },
  {
    id: "search",
    name: "网络搜索",
    capability: "web_search",
    tools: { web_search: "搜索网络", fetch_content: "获取网页内容", get_search_content: "读取搜索结果" },
  },
  {
    id: "network",
    name: "网络请求与流量",
    tools: {
      http_request: "发送 HTTP 请求",
      traffic_search: "搜索网络流量",
      search_finding_traffic: "查询发现关联流量",
      bind_finding_traffic: "关联发现与流量",
    },
  },
  {
    id: "knowledge",
    name: "资产与知识图谱",
    tools: {
      context_search: "搜索上下文",
      context_get: "读取上下文",
      graph_overview: "查看图谱概览",
      asset_search: "搜索资产",
      asset_get: "查看资产",
      insert_assets: "写入资产",
      record_fact: "记录事实",
      report_finding: "上报发现",
      list_findings: "列出发现",
      get_finding: "读取发现详情",
      update_finding_report: "更新发现报告",
      record_conversation_fact: "记录对话事实",
      report_conversation_finding: "上报对话发现",
    },
  },
  {
    id: "planning",
    name: "目标与任务编排",
    tools: {
      ask_user: "向用户提问",
      add_intent: "创建工作意图",
      dispatch_intents: "派发工作意图",
      add_hint: "补充任务提示",
      prove_goal: "提交目标证明",
      kill_work: "终止工作",
      steer_work: "立即纠偏",
      add_task_scope: "补充任务范围",
      todo_write: "维护待办计划",
      set_goals: "设置目标",
      set_constraints: "设置约束",
      register_user_target: "登记用户目标",
      list_tasks: "列出任务",
      get_task: "读取任务",
      list_llm_profiles: "查看模型配置",
      spawn_task: "创建任务",
      pause_task: "暂停任务",
      resume_task: "恢复任务",
      add_task_hint: "补充跨任务提示",
    },
  },
  {
    id: "resources",
    name: "MCP 资源读取",
    tools: {
      list_mcp_resources: "列出 MCP 资源",
      list_mcp_resource_templates: "列出 MCP 资源模板",
      read_mcp_resource: "读取 MCP 资源",
    },
  },
];

export function groupTools(tools: Tool[]) {
  const assigned = new Set(groups.flatMap((g) => Object.keys(g.tools)));
  return [
    ...groups.map((g) => ({ ...g, items: tools.filter((t) => t.kind === "builtin" && t.key in g.tools) })),
    {
      id: "other",
      name: "其他内置工具",
      items: tools.filter((t) => t.kind === "builtin" && !assigned.has(t.key)),
      capability: undefined,
    },
    { id: "custom", name: "自定义工具", items: tools.filter((t) => t.kind !== "builtin"), capability: undefined },
  ].filter((g) => g.items.length);
}
export function toolLabel(tool: Tool) {
  return tool.kind === "builtin" ? (groups.find((g) => tool.key in g.tools)?.tools[tool.key] ?? tool.key) : tool.key;
}
/** Granting a capability's tools also opens its Agent gate, in the same transaction. */
export function toolChanges(tools: Tool[], enabled: boolean, capability?: Capability): AgentToolAccessPatch[] {
  return [
    ...(enabled && capability ? [{ kind: "capability" as const, key: capability, enabled: true }] : []),
    ...tools
      .filter((t) => t.bound !== enabled)
      .map((t) => ({ kind: "tool" as const, key: t.key, registration_id: t.registration_id, enabled })),
  ];
}
