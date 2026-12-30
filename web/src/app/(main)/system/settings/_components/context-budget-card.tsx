"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from "@/components/ui/card";
import { Field, FieldGroup, FieldLabel, FieldDescription, FieldError } from "@/components/ui/field";
import { api } from "@/lib/api";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { CONTEXT_BUDGET_KEYS, contextBudgetFromK, readContextBudgets, type ContextBudgetKey, type ContextBudgets } from "@/lib/context-budget";

const labels = { planner_context_budget_tokens: "Planner 上下文（K Token）", worker_context_budget_tokens: "Worker 上下文（K Token）" };
type Draft = Record<ContextBudgetKey, string>;

function budgetDraft(values: ContextBudgets): Draft {
  return {
    planner_context_budget_tokens: String(values.planner_context_budget_tokens / 1000),
    worker_context_budget_tokens: String(values.worker_context_budget_tokens / 1000),
  };
}

export function ContextBudgetCard() {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [compactionDisabled,setCompactionDisabled]=useState(true);
  const [workerLimit, setWorkerLimit] = useState("");
  const [cachePercent,setCachePercent]=useState("0");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const settings = await api.settings();
      const values = readContextBudgets(settings);
      setCompactionDisabled(settings.context_compaction_disabled!==false);
      if (!Number.isSafeInteger(settings.worker_total_token_limit) || settings.worker_total_token_limit! < 0)
        throw new Error("服务未返回有效的 Worker 单次执行额度，请核对后端版本。");
      setWorkerLimit(String(settings.worker_total_token_limit));
      const percent=settings.worker_cache_read_budget_percent;
      if(!Number.isInteger(percent)||percent!<0||percent!>100)throw new Error("服务未返回有效的缓存预算比例，请核对后端版本。");
      setCachePercent(String(percent));
      setDraft(budgetDraft(values));
    } catch (error) {
      setLoadError((error as Error).message);
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const limitInvalid = !/^\d+$/.test(workerLimit) || !Number.isSafeInteger(Number(workerLimit));
  const cacheInvalid=!/^\d+$/.test(cachePercent)||Number(cachePercent)>100;
  const invalid = limitInvalid || cacheInvalid || (!compactionDisabled && draft !== null && CONTEXT_BUDGET_KEYS.some(key => contextBudgetFromK(draft[key]) === null));
  async function save() {
    if (!draft || invalid || loading || loadError) return;
    const patch = {
      context_compaction_disabled: compactionDisabled,
      worker_total_token_limit: Number(workerLimit),
      worker_cache_read_budget_percent: Number(cachePercent),
      ...(compactionDisabled ? {} : {
        planner_context_budget_tokens: contextBudgetFromK(draft.planner_context_budget_tokens)!,
        worker_context_budget_tokens: contextBudgetFromK(draft.worker_context_budget_tokens)!,
      }),
    };
    setSaving(true);
    setSaved(false);
    try {
      const settings = await api.setSettings(patch);
      const confirmed = readContextBudgets(settings);
      if (settings.context_compaction_disabled !== patch.context_compaction_disabled || settings.worker_total_token_limit !== patch.worker_total_token_limit || settings.worker_cache_read_budget_percent!==patch.worker_cache_read_budget_percent || (!compactionDisabled && CONTEXT_BUDGET_KEYS.some(key => confirmed[key] !== patch[key]))) throw new Error("服务端未确认保存值，请刷新后核对。");
      setDraft(budgetDraft(confirmed));
      setSaved(true);
      toast.success("上下文与用量设置已保存");
    } catch (error) { toast.error(`保存失败：${(error as Error).message}`); }
    finally { setSaving(false); }
  }

  return <Card className="mb-4 break-inside-avoid md:mb-6">
    <CardHeader>
      <CardTitle>Agent 上下文与用量</CardTitle>
      <CardDescription>
        上下文压缩阈值以 K Token 填写，1K 等于 1,000 token。
      </CardDescription>
    </CardHeader>
    <CardContent>
      <FieldGroup>
        <Field>
          <div className="flex items-center justify-between gap-3">
            <FieldLabel htmlFor="context-compaction-disabled">取消上下文压缩</FieldLabel>
            <Switch id="context-compaction-disabled" checked={compactionDisabled} disabled={loading || saving || !!loadError}
              aria-describedby="context-compaction-disabled-help"
              onCheckedChange={checked => { setCompactionDisabled(checked); setSaved(false); }} />
          </div>
          <FieldDescription id="context-compaction-disabled-help">
            默认开启；开启后，所有 Agent（包括 Planner、Worker、主 Agent、报告 Agent 和独立对话）均不进行自动、超限恢复或手动压缩。
            禁用期间保留已保存的压缩阈值。输入超限时保留原始会话并停止本轮，可切换到更大窗口的模型或允许压缩后重试。
            保存后，新启动及恢复的会话使用此设置；正在运行的会话也会在下次压缩前检查。已完成的历史压缩不会自动还原；关闭此开关后，从下一次运行恢复压缩。
          </FieldDescription>
        </Field>
        {CONTEXT_BUDGET_KEYS.map(key => {
          const error = !compactionDisabled && draft !== null && contextBudgetFromK(draft[key]) === null;
          return <Field key={key} data-invalid={error} data-disabled={loading || saving || !!loadError || compactionDisabled}>
            <FieldLabel htmlFor={key}>{labels[key]}</FieldLabel>
            <Input id={key} inputMode="decimal" value={draft?.[key] ?? ""} placeholder={loading ? "加载中…" : "填 0 使用 PI 自动压缩"}
              disabled={loading || saving || !!loadError || compactionDisabled} aria-invalid={error} aria-describedby={`${key}-help${error ? ` ${key}-error` : ""}`}
              onChange={event => { setDraft(previous => previous && { ...previous, [key]: event.target.value }); setSaved(false); }} />
            <FieldDescription id={`${key}-help`}>填 0 时，PI 根据当前模型的上下文窗口自动触发压缩。填 8.192–1000K 可指定压缩阈值。</FieldDescription>
            {error && <FieldError id={`${key}-error`}>请输入 0 或 8.192–1000，最多三位小数；不能为空。</FieldError>}
          </Field>;
        })}
        <FieldDescription>
          未取消压缩时，较小阈值可减少输入，但会更频繁地生成摘要。超出所选模型容量时自动收紧并预留空间；模型容量仍在 LLM 配置中设置。
          保存后不打断当前执行，下一轮 Planner、下一次 Worker 执行或恢复时生效。原始会话和证据保留。
        </FieldDescription>
        <Field data-invalid={draft !== null && limitInvalid} data-disabled={loading || saving || !!loadError}>
          <FieldLabel htmlFor="worker-total-token-limit">每个 Worker 单次执行预算（token）</FieldLabel>
          <Input id="worker-total-token-limit" inputMode="numeric" value={workerLimit} placeholder="10000000"
            disabled={loading || saving || !!loadError} aria-invalid={draft !== null && limitInvalid}
            aria-describedby="worker-total-token-help"
            onChange={event => { setWorkerLimit(event.target.value); setSaved(false); }} />
          <FieldDescription id="worker-total-token-help">默认 1,000 万 token。按输入与输出累计，已确认的缓存读取按下方比例计入预算；真实用量统计始终保留。填 0 表示不限。每个 Worker 的单次执行独立累计；恢复或重新执行时使用新预算。同次执行中的请求重试、模型切换、收尾与压缩共用该预算，临近额度时预留收尾空间。</FieldDescription>
          {draft !== null && limitInvalid && <FieldError>请输入非负安全整数。</FieldError>}
        </Field>
        <Field data-invalid={cacheInvalid} data-disabled={loading || saving || !!loadError}>
          <FieldLabel htmlFor="worker-cache-budget-percent">缓存读取计入预算的比例（%）</FieldLabel>
          <Input id="worker-cache-budget-percent" inputMode="numeric" value={cachePercent} disabled={loading || saving || !!loadError}
            aria-invalid={cacheInvalid} aria-describedby="worker-cache-budget-help"
            onChange={event=>{setCachePercent(event.target.value);setSaved(false);}} />
          <FieldDescription id="worker-cache-budget-help">默认 0，不占执行预算；10 表示按十分之一计入；100 恢复全额计入。非缓存输入、缓存写入和输出全额计入；失败或中止请求仅计入已记录用量，缺失部分保留为未知，不按单次请求上限补扣。保存后从下一次模型请求起按新口径检查，不修改历史用量。</FieldDescription>
          {cacheInvalid&&<FieldError>请输入 0–100 的整数。</FieldError>}
        </Field>
        {loadError && <FieldError>{loadError}</FieldError>}
        {saved && <FieldDescription role="status">上下文与用量设置已保存</FieldDescription>}
      </FieldGroup>
    </CardContent>
    <CardFooter className="flex flex-wrap gap-2">
      {loadError ? <Button variant="outline" disabled={loading} onClick={() => void load()}>重新加载</Button> : <>
        <Button disabled={loading || saving || invalid || !draft} onClick={() => void save()}>
          {saving && <Loader2Icon data-icon="inline-start" className="animate-spin" />}保存设置
        </Button>
        <Button variant="outline" disabled={loading || saving || !draft} onClick={() => { setCompactionDisabled(true);setWorkerLimit("10000000");setCachePercent("0"); setSaved(false); }}>填入默认值</Button>
      </>}
    </CardFooter>
  </Card>;
}
