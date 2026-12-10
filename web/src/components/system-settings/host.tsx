"use client";
import { Suspense, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { SettingsDialog, SettingsPanel } from "@/components/settings-dialog";
import { Button } from "@/components/ui/button";
import { SettingsPanelActive } from "./panel-scope";
import { closeSystemSettings, openSystemSettings, settingsSection, systemPagePath, type SystemSettingKey } from "@/lib/system-settings";
import { systemSettingsItems } from "@/navigation/sidebar/sidebar-items";
const loading = () => (
  <p role="status" className="text-muted-foreground">
    正在加载配置…
  </p>
);
const panels = {
  about: dynamic(() => import("@/app/(main)/system/about/panel"), { loading }),
  llm: dynamic(() => import("@/app/(main)/system/llm/panel"), { loading }),
  agents: dynamic(() => import("@/app/(main)/system/agents/panel"), { loading }),
  "tool-access": dynamic(() => import("@/app/(main)/system/tool-access/panel"), { loading }),
  "web-search": dynamic(() => import("@/app/(main)/system/web-search/panel"), { loading }),
  logs: dynamic(() => import("@/app/(main)/system/logs/panel"), { loading }),
  settings: dynamic(() => import("@/app/(main)/system/settings/panel"), { loading }),
  appearance: dynamic(
    () => import("@/app/(main)/_components/sidebar/layout-controls").then((m) => m.AppearancePreferences),
    { loading },
  ),
};
function SettingsHost() {
  const router = useRouter();
  const params = useSearchParams();
  const requested = params.get("settingsTab");
  const settingsRequested = params.get("settings") === "true";
  const movedPage = settingsRequested ? systemPagePath(requested) : undefined;
  const open = settingsRequested && !movedPage;
  const section = settingsSection(requested);
  const agentKey = params.get("settingsAgent") ?? undefined;
  const [visited, setVisited] = useState<SystemSettingKey[]>([]);
  useEffect(() => {
    if (movedPage) router.replace(movedPage);
  }, [movedPage, router]);
  useEffect(() => {
    if (open) setVisited((old) => (old.includes(section) ? old : [...old, section]));
    else setVisited([]);
  }, [open, section]);
  const loaded = open ? [...new Set([...visited, section])] : visited;
  return (
    <SettingsDialog
      open={open}
      onOpenChange={(value) => {
        if (!value) closeSystemSettings();
      }}
      className="system-settings-dialog"
      title="系统设置"
      description={section === "about" ? "查看当前版本与更新记录。" : "统一管理平台配置与个人界面偏好。"}
      sections={systemSettingsItems}
      section={section}
      onSectionChange={(value) => openSystemSettings(settingsSection(value))}
      footer={
        <>
          <p className="mr-auto text-xs text-muted-foreground">{section === "about" ? "版本信息由当前运行的服务提供。" : section === "tool-access" ? "工具、MCP 和 Skill 授权统一管理，修改自动保存。" : "请使用各项保存按钮提交修改，开关按说明即时生效。"}</p>
          <Button variant="outline" onClick={closeSystemSettings}>
            关闭
          </Button>
        </>
      }
    >
      {loaded.map((key) => {
        const Panel = panels[key];
        const AccessPanel = panels["tool-access"];
        return (
          <SettingsPanel key={key} value={key} className="system-settings-panel">
            <SettingsPanelActive value={open && section === key}>
              {key === "agents" ? <panels.agents initialAgentKey={agentKey} /> : key === "tool-access" ? <AccessPanel initialAgentKey={agentKey} initialCategory={params.get("settingsAccessTab") ?? undefined} /> : <Panel />}
            </SettingsPanelActive>
          </SettingsPanel>
        );
      })}
    </SettingsDialog>
  );
}
export function SystemSettingsHost() {
  return (
    <Suspense fallback={null}>
      <SettingsHost />
    </Suspense>
  );
}
