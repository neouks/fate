import type { ResourceBindingMatrix } from "@/lib/types";

type Tool = ResourceBindingMatrix["resources"][number];
const groups: Array<{ id: string; name: string; tools: Record<string, string> }> = [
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
    tools: { web_search: "搜索公开网页" },
  },
  {
    id: "network",
    name: "网络请求与流量",
    tools: {
      http_request: "发送 HTTP 请求",
      traffic_search: "搜索网络流量",
      bind_finding_traffic: "关联发现与流量",
    },
  },
  {
    id: "knowledge",
    name: "资产与上下文",
    tools: {
      context_search: "搜索上下文",
      context_get: "读取上下文",
      graph_overview: "查看图谱概览",
      asset_search: "搜索资产",
      asset_get: "查看资产",
      insert_assets: "写入资产",
      record_fact: "记录事实",
      dictionary_lookup: "查看已维护的字典",
    },
  },
  {
    id: "findings",
    name: "发现与报告",
    tools: {
      report_finding: "上报发现",
      list_findings: "列出发现",
      get_finding: "读取发现详情",
      update_finding_report: "更新发现报告",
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
  const builtins = tools.filter((tool) => !tool.tool_kind || tool.tool_kind === "builtin");
  const custom = tools.filter((tool) => tool.tool_kind && tool.tool_kind !== "builtin");
  const customTypes: Record<string, string> = { bash: "自定义命令工具", script: "自定义脚本工具", http: "自定义 API 工具" };
  return [
    ...groups.map(({ id, name, tools: descriptions }) => ({
      id, name,
      items: builtins.filter((tool) => Object.hasOwn(descriptions, tool.id))
        .map((tool) => ({ ...tool, description: descriptions[tool.id] })),
    })),
    {
      id: "other",
      name: "其他内置工具",
      items: builtins.filter((tool) => !assigned.has(tool.id)),
    },
    {
      id: "custom",
      name: "自定义工具",
      items: custom.map((tool) => ({
        ...tool,
        description: tool.description?.trim() || customTypes[tool.tool_kind ?? ""] || "自定义工具",
      })),
    },
  ].filter((g) => g.items.length);
}
