"use client";
import * as React from "react";
import Link from "next/link";
import { openSystemSettings, SYSTEM_PAGE_PATHS } from "@/lib/system-settings";
import { BrainIcon, GaugeIcon, PaletteIcon, ArchiveIcon, ArrowUpRightIcon, ChevronDownIcon, DownloadIcon } from "lucide-react";
import { toast } from "sonner";
import { SettingsDialog, SettingsPanel } from "@/components/settings-dialog";
import { TaskLLMProfileChain } from "@/components/task-llm-profile-chain";
import { Card, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useTaskLogExport } from "./task-log-export";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { FieldSet, FieldLegend, FieldDescription, Field, FieldLabel } from "@/components/ui/field";
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@/components/ui/collapsible";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Spinner } from "@/components/ui/spinner";
import { AppearancePreferences } from "../../../_components/sidebar/layout-controls";
import { taskGateLabels, taskGateDescriptions } from "@/lib/task-gate-policy";
import { ExecutionControl } from "./execution-control";
import { api } from "@/lib/api";
import { settingsProfiles, taskModelSelection } from "@/lib/task-model-settings";
import type { LLMProfile, Task } from "@/lib/types";

const sections = [
  { key: "model", label: "模型", icon: BrainIcon },
  { key: "execution", label: "执行模式", icon: GaugeIcon },
  { key: "appearance", label: "外观与布局", icon: PaletteIcon },
  { key: "logs", label: "日志导出", icon: DownloadIcon },
  { key: "archive", label: "归档", icon: ArchiveIcon },
];
export function TaskSettings({
  task,
  profiles,
  onClose,
  onUpdated,
  modeControl,
  archive,
}: {
  task: Task;
  profiles: LLMProfile[];
  onClose: () => void;
  onUpdated: () => void;
  modeControl: React.ReactNode;
  archive: React.ReactNode;
}) {
  const [section, setSection] = React.useState("model");
  const logExport = useTaskLogExport(task.id, section === "logs");
  // Only initialize when the dialog opens, never from the task polling response.
  const normalizedProfiles = React.useMemo(() => settingsProfiles(profiles), [profiles]);
  const [ids, setIDs] = React.useState(() => taskModelSelection(task).ids);
  const [active, setActive] = React.useState(() => taskModelSelection(task).active);
  const [saved, setSaved] = React.useState(() =>
    JSON.stringify([taskModelSelection(task).ids, taskModelSelection(task).active]),
  );
  const [saving, setSaving] = React.useState(false),
    [error, setError] = React.useState("");
  const portal = React.useRef<HTMLDivElement>(null);
  const dirty = JSON.stringify([ids, active]) !== saved;
  const exhausted = task.llm_failover_state === "chain_exhausted";
  const changeIDs = (next: string[]) => {
    setIDs(next);
    setActive((current) => (next.includes(current) ? current : (next[0] ?? "")));
  };
  async function save() {
    setSaving(true);
    setError("");
    try {
      const result = await api.updateTaskLLMProfiles(task.id, ids.map(Number), active ? Number(active) : undefined);
      setSaved(JSON.stringify([ids, active]));
      toast.success(result.queued?"模型配置已保存，任务已进入恢复队列":result.resumed?"模型配置已保存，任务已恢复":"模型配置已保存");
      onUpdated();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <SettingsDialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
      title="任务设置"
      description={`${task.name || task.description || "任务"} · #${task.id}`}
      sections={sections}
      section={section}
      onSectionChange={setSection}
      links={
        <>
          <p className="settings-kicker">平台管理</p>
          <Button
            variant="ghost"
            onClick={() => {
              onClose();
              openSystemSettings("llm");
            }}
          >
            模型配置
            <ArrowUpRightIcon data-icon="inline-end" />
          </Button>
          {[
            ["MCP", SYSTEM_PAGE_PATHS.mcp],
            ["Skill", SYSTEM_PAGE_PATHS.skills],
            ["工具", SYSTEM_PAGE_PATHS.tools],
          ].map(([label, path]) => (
            <Button key={path} asChild variant="ghost">
              <Link href={path} onNavigate={onClose}>
                {label}
                <ArrowUpRightIcon data-icon="inline-end" />
              </Link>
            </Button>
          ))}
        </>
      }
      footer={
        section === "logs" ? logExport.footer : section === "model" ? (
          <>
            <span className="mr-auto text-sm text-muted-foreground">{dirty ? "有未保存的更改" : "当前配置已保存"}</span>
            <Button onClick={() => void save()} disabled={saving || (!dirty && !exhausted)}>
              {saving && <Spinner />}
              {saving ? "保存中…" : exhausted ? "保存并重置" : "保存更改"}
            </Button>
          </>
        ) : (
          <span className="text-sm text-muted-foreground">
            {section === "appearance" ? "外观偏好即时保存" : "操作以服务端确认结果为准"}
          </span>
        )
      }
    >
      <SettingsPanel value="model">
        <div ref={portal} className="flex flex-col gap-7">
          <FieldSet>
            <FieldLegend>本任务使用的模型</FieldLegend>
            <FieldDescription>
              仅覆盖本任务；未指定时跟随 Agent 或全局默认。保存后从下一次模型调用生效。
            </FieldDescription>
            {exhausted && (
              <Alert variant="destructive">
                <AlertDescription>
                  {task.llm_failover_reason || "配置链已耗尽，请选择可用模型并保存重置。"}
                </AlertDescription>
              </Alert>
            )}
            <RadioGroup
              value={ids.length ? active : "default"}
              disabled={saving}
              onValueChange={(id) => {
                if (id === "default") {
                  setIDs([]);
                  setActive("");
                } else {
                  if(!ids.includes(id))setIDs([id,...ids]);
                  setActive(id);
                }
              }}
              aria-label="本任务使用的模型"
              className="model-options"
            >
              {[
                { id: "default", name: "跟随默认配置", model: "使用 Agent 绑定或全局默认模型" },
                ...normalizedProfiles,
              ].map((profile) => (
                <Field
                  key={profile.id}
                  orientation="horizontal"
                  className="model-option"
                  data-selected={(ids.length ? active : "default") === profile.id}
                >
                  <RadioGroupItem id={`task-model-${profile.id}`} value={profile.id} />
                  <FieldLabel htmlFor={`task-model-${profile.id}`}>
                    <BrainIcon aria-hidden="true" />
                    <span>
                      <strong>{profile.name}</strong>
                      <small>{profile.model}</small>
                    </span>
                  </FieldLabel>
                </Field>
              ))}
            </RadioGroup>
          </FieldSet>
          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button variant="ghost" className="w-full justify-between">
                候补配置与顺序 {ids.length > 0 ? `· ${ids.length} 项` : ""}
                <ChevronDownIcon />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="pt-4">
              <TaskLLMProfileChain
                profiles={normalizedProfiles}
                value={ids}
                onValueChange={changeIDs}
                activeProfileId={active}
                onActiveProfileChange={setActive}
                disabled={saving}
                portalContainer={portal}
              />
            </CollapsibleContent>
          </Collapsible>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
        </div>
      </SettingsPanel>
      <SettingsPanel value="execution" className="flex flex-col gap-5">
        <h3 className="font-medium">任务执行</h3>
        <p className="text-muted-foreground">
          托管模式由 Planner 自动规划；手工模式由用户或 Main Agent 下发意图。切换不会改变当前意图的授权。
        </p>
        <div className="flex flex-col gap-4">
          <ExecutionControl task={task} onUpdated={onUpdated} modeControl={modeControl} />
          <Card>
            <CardHeader>
              <CardTitle>
                模型审计拦截策略：{task.command_gate_mode ? taskGateLabels[task.command_gate_mode] : "沿用全局配置"}
              </CardTitle>
              <CardDescription>
                {task.command_gate_mode
                  ? taskGateDescriptions[task.command_gate_mode]
                  : "此任务创建于任务级策略上线前，继续沿用全局门禁与模型审查设置。"}
              </CardDescription>
            </CardHeader>
          </Card>
        </div>
      </SettingsPanel>
      <SettingsPanel value="appearance">
        <AppearancePreferences />
      </SettingsPanel>
      <SettingsPanel value="logs">{logExport.content}</SettingsPanel>
      <SettingsPanel value="archive" className="flex flex-col gap-5">
        <h3 className="font-medium">归档任务</h3>
        <p className="text-muted-foreground">
          归档会压缩任务工作目录中的文件，包括临时文件。还原时取回文件并恢复任务可见性。
        </p>
        {archive}
      </SettingsPanel>
    </SettingsDialog>
  );
}
