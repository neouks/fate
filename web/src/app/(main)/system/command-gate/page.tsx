"use client";

import { useCallback, useEffect, useState } from "react";
import { Save } from "lucide-react";
import { toast } from "sonner";
import { http } from "@/lib/api";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle, CardDescription, CardAction } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@/components/ui/collapsible";
import { ReviewSettings, ReviewAudit, defaultReview, type Profile } from "./audit-panel";
import { RulesPanel, visibleRules, type Config, type Rule } from "./rules-panel";

type State = { revision: number; config: Config; builtins: Rule[]; profiles?: Profile[] };
export default function CommandGatePage() {
  const [state, setState] = useState<State>(),
    [config, setConfig] = useState<Config>(),
    [error, setError] = useState(""),
    [saving, setSaving] = useState(false);
  const dirty = !!state && JSON.stringify(state.config) !== JSON.stringify(config);
  const load = useCallback(async () => {
    try {
      const result = await http<State>("/command-gate");
      setState(result);
      setConfig(result.config);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  async function save() {
    if (!state || !config || saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await http<State>("/command-gate", {
        method: "PUT",
        body: JSON.stringify({ revision: state.revision, config }),
      });
      setState({ ...result, profiles: state.profiles });
      setConfig(result.config);
      toast.success("配置已保存，下一次工具调用生效");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  if (!state || !config)
    return (
      <div className="p-6">
        {error ? (
          <Alert variant="destructive">
            <AlertTitle>配置加载失败</AlertTitle>
            <AlertDescription>
              {error}
              <Button variant="outline" onClick={() => void load()}>
                重试
              </Button>
            </AlertDescription>
          </Alert>
        ) : (
          <Skeleton className="h-40 w-full" />
        )}
      </div>
    );
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-5 p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">门禁拦截</h1>
          <p className="text-sm text-muted-foreground">逐次检查命令和工具操作。拦截仅影响当前调用，派单、上下文查询和结果写回可继续。</p>
        </div>
        <Button disabled={saving || !dirty} onClick={() => void save()}>
          <Save data-icon="inline-start" />
          {saving ? "保存中…" : "保存配置"}
          {dirty ? " · 未保存" : ""}
        </Button>
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertTitle>保存失败</AlertTitle>
          <AlertDescription>
            {error}
            <Button variant="outline" onClick={() => void load()}>
              重新加载已保存配置
            </Button>
          </AlertDescription>
        </Alert>
      )}
      <Card>
        <CardHeader>
          <CardTitle>全局门禁{config.enabled ? "已开启" : "已关闭"}</CardTitle>
          <CardDescription>用于沿用全局配置的任务与独立会话。任务创建时选择的开启、关闭或提问策略不受此开关影响。</CardDescription>
          <CardAction>
            <Switch
              aria-label="启用全局门禁"
              checked={config.enabled}
              disabled={saving}
              onCheckedChange={(enabled) => setConfig({ ...config, enabled })}
            />
          </CardAction>
        </CardHeader>
      </Card>
      <RulesPanel config={config} builtins={state.builtins} busy={saving} change={setConfig} />
      <Collapsible>
        <CollapsibleTrigger asChild>
          <Button variant="outline" className="justify-start">
            模型审查设置 · {config.review?.enabled ? "全局已开启" : "全局未开启"}
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-3">
          <ReviewSettings
            value={config.review ?? defaultReview}
            profiles={state.profiles ?? []}
            change={(review) => setConfig({ ...config, review })}
          />
        </CollapsibleContent>
      </Collapsible>
      <ReviewAudit rules={visibleRules(state.config, state.builtins)} />
    </div>
  );
}
