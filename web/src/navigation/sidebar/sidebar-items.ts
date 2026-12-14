import {
  Bot,
  Brain,
  BookOpen,
  Bug,
  Globe,
  Info,
  LayoutDashboard,
  type LucideIcon,
  MessageSquare,
  Network,
  Palette,
  Plug,
  Radio,
  ScrollText,
  Settings2,
  ShieldCheck,
  Sparkles,
  Target,
  Terminal,
  Wrench,
} from "lucide-react";

import { SYSTEM_PAGE_PATHS, type SystemSettingKey } from "@/lib/system-settings";

interface NavItem {
  title: string;
  url: string;
  icon: LucideIcon;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

export const sidebarItems: NavGroup[] = [
  {
    label: "工作区",
    items: [
      { title: "仪表盘", url: "/dashboard", icon: LayoutDashboard },
      { title: "任务", url: "/function/tasks", icon: Target },
      { title: "发现", url: "/function/findings", icon: Bug },
      { title: "资产", url: "/function/assets", icon: Network },
    ],
  },
  {
    label: "会话与运行",
    items: [
      { title: "独立会话", url: "/chat", icon: MessageSquare },
      { title: "服务器交互", url: "/function/servers", icon: Terminal },
      { title: "LLM 录制", url: "/function/llm-records", icon: Radio },
    ],
  },
  {
    label: "组件管理",
    items: [
      { title: "Skill", url: SYSTEM_PAGE_PATHS.skills, icon: Sparkles },
      { title: "工具", url: SYSTEM_PAGE_PATHS.tools, icon: Wrench },
      { title: "门禁拦截", url: "/system/command-gate", icon: ShieldCheck },
      { title: "MCP", url: SYSTEM_PAGE_PATHS.mcp, icon: Plug },
      { title: "字典", url: "/system/dictionaries", icon: BookOpen },
    ],
  },
];

export const systemSettingsItems: { key: SystemSettingKey; label: string; icon: LucideIcon }[] = [
  { key: "llm", label: "模型配置", icon: Brain },
  { key: "agents", label: "Agent", icon: Bot },
  { key: "tool-access", label: "资源授权", icon: ShieldCheck },
  { key: "web-search", label: "网络搜索", icon: Globe },
  { key: "logs", label: "系统日志", icon: ScrollText },
  { key: "settings", label: "系统配置", icon: Settings2 },
  { key: "appearance", label: "外观与布局", icon: Palette },
  { key: "about", label: "关于", icon: Info },
];
