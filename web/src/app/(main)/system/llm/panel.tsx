"use client";
import {SettingsPanelSheet as Sheet} from "@/components/system-settings/panel-scope";

import * as React from "react";

import {
  Loader2Icon,
  PlugZapIcon,
  PlusIcon,
  RefreshCwIcon,
  SaveIcon,
  StarIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import {Field,FieldGroup,FieldLabel,FieldDescription} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/lib/api";
import type { AutomaticWindow, LLMPoolStatus, LLMProfile, LLMRetryOverride } from "@/lib/types";
import { cn } from "@/lib/utils";

import { ProfileRetryFields, RetryPolicyPanel, ZERO_OVERRIDE } from "./_components/retry";

// 思考开关(thinking.type)与思考强度(reasoning_effort)是两个【互相独立】的字段，
// 各自单独设置——有些接口没有 thinking 字段、只靠强度参数就能激活思考，故需解耦。
// 存库空字符串 = 该字段【不发送】；Radix Select 不接受空 value，故 UI 用 "none"
// 哨兵表示不发送，存取时与 "" 互转（NONE / fromStore / toStore）。
const WINDOW_SOURCES = { custom: "自定义", provider: "服务商回执", metadata: "模型元数据", catalog: "PI 目录估值", default: "平台默认" };
const NONE = "none";
const fromStore = (v?: string) => (v ? v : NONE);
const toStore = (v: string) => (v === NONE ? "" : v);
const THINKING_TYPES: { value: string; label: string }[] = [
  { value: NONE, label: "跟随供应商默认" },
  { value: "disabled", label: "关闭" },
  { value: "enabled", label: "开启" },
];
// 输出上限用哪个请求字段名（仅 openai 格式有意义）。NONE ↔ "" 走同一套哨兵转换。
const MAX_TOKENS_FIELDS: { value: string; label: string }[] = [
  { value: NONE, label: "自动按协议选择" },
  { value: "max_tokens", label: "max_tokens" },
  { value: "max_completion_tokens", label: "max_completion_tokens" },
];
// 另外两种格式各自定死了字段名，选项对它们无意义，说明文案里直接讲清楚。
const MAX_TOKENS_FIELD_HINTS: Record<string, string> = {
  openai:
    "上限发哪个键。默认由 SDK 按供应商选择；可手动指定 max_tokens；OpenAI 官方推理模型（o 系列 / GPT-5）反过来只认 max_completion_tokens，收到 max_tokens 会直接报 unsupported_parameter。",
  anthropic: "仅 openai 格式可选。Anthropic 的字段名固定为 max_tokens。",
  "openai-responses": "仅 openai 格式可选。Responses API 的字段名固定为 max_output_tokens。",
};
const EFFORT_LEVELS: { value: string; label: string }[] = [
  { value: NONE, label: "跟随供应商默认" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
  { value: "max", label: "max" },
];

type ModelCheck =
  | { state: "queued" | "checking" }
  | { state: "available"; latency?: number; constraints?:{status:string;diagnostic:string} }
  | { state: "unavailable"; error: string };

function ConfigurationStatus({ profile, check }: { profile: LLMProfile; check?: ModelCheck }) {
  if (!check) return <Badge variant="outline">{profile.api_key_hint ? "已配置" : "未配置 Key"}</Badge>;
  if (check.state === "available") {
    return <Badge variant={check.constraints?.status==='probe_passed'?'success':'warning'}
      title={check.constraints?.diagnostic}>文本可用{check.latency != null && ` · ${check.latency} ms`}</Badge>;
  }
  if (check.state === "unavailable") return <Badge variant="destructive">不可用</Badge>;
  return check.state === "checking"
    ? <Badge variant="secondary"><Spinner data-icon="inline-start" aria-hidden />检测中</Badge>
    : <Badge variant="outline">等待检测</Badge>;
}

function useModelChecks() {
  const [checks, setChecks] = React.useState<Record<string, ModelCheck>>({});
  const [running, setRunning] = React.useState(false);
  const batch = React.useRef<{controller: AbortController; queue: Set<string>} | null>(null);
  React.useEffect(() => () => batch.current?.controller.abort(), []);

  function invalidate(id: string) {
    batch.current?.queue.delete(String(id));
    setChecks(previous => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }

  async function checkAll(profiles: LLMProfile[]) {
    if (batch.current || !profiles.length) return;
    const controller = new AbortController();
    const queue = new Set(profiles.map(p => String(p.id)));
    batch.current = { controller, queue };
    setRunning(true);
    setChecks(Object.fromEntries(profiles.map(p => [p.id, { state: "queued" }])));
    // Ignore late responses after the user edits or deletes a saved configuration.
    function update(id: string, check: ModelCheck) {
      setChecks(previous => previous[id] ? { ...previous, [id]: check } : previous);
    }
    const ids = queue.values();
    async function runQueue() {
      for (const id of ids) {
        if (controller.signal.aborted) return;
        update(id, { state: "checking" });
        // A streaming diagnostic can include a second, non-streaming 60s probe.
        try {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(130_000)]);
          const result = await api.testSavedLLM(id, signal);
          if (controller.signal.aborted) return;
          update(id, result.ok
            ? { state: "available", latency: result.latency_ms, constraints:result.tool_constraints }
            : { state: "unavailable", error: result.error || "模型未通过连接测试" });
        } catch (error) {
          if (controller.signal.aborted) return;
          const message = error instanceof Error ? error.message : "检测请求失败";
          update(id, { state: "unavailable", error: error instanceof DOMException && error.name === "TimeoutError" ? "检测超时" : message });
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(3, profiles.length) }, runQueue));
    } finally {
      batch.current = null;
      if (!controller.signal.aborted) setRunning(false);
    }
  }

  const results = Object.values(checks);
  const available = results.filter(check => check.state === "available").length;
  const unavailable = results.filter(check => check.state === "unavailable").length;
  return { checks, running, checkAll, invalidate, available, unavailable, total: results.length };
}

// ─────────────────────────────────────────────────────────────────────────────
// 候补配置抽屉
// ─────────────────────────────────────────────────────────────────────────────

function PoolSheet({
  open,
  onOpenChange,
  pool,
  onReload,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  pool: LLMPoolStatus | null;
  onReload: () => Promise<void>;
}) {
  const [busy, setBusy] = React.useState(false);

  async function toggle(patch: { llm_pool_enabled?: boolean; llm_pool_bind_fallback?: boolean }) {
    if (busy) return;
    setBusy(true);
    try {
      await api.setSettings(patch);
      await onReload();
      if (patch.llm_pool_enabled !== undefined) {
        toast.success(patch.llm_pool_enabled ? "已开启 LLM 候补" : "已关闭 LLM 候补");
      } else {
        toast.success("已更新兜底设置");
      }
    } catch (e) {
      toast.error(`设置失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  const enabled = pool?.enabled ?? false;
  const chain = pool?.chain ?? [];
  // 参与候补的成员（排除被标记「不参与候补」的），顺序即后端实际的尝试顺序。
  const inChain = chain.filter((m) => m.active || !m.excluded);

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="flex flex-col gap-0 p-0 data-[side=right]:sm:max-w-lg">
        <SheetHeader className="px-4">
          <SheetTitle className="flex items-center gap-2">
            <ZapIcon className="size-4" /> LLM 候补 · 故障转移
          </SheetTitle>
          <SheetDescription>
            开启后，<b>未指定模型</b>的 Agent 在当前配置不可用（余额不足 / Key 失效 / 限流 /
            服务异常）时自动切到下一个配置。
          </SheetDescription>
        </SheetHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-6">
          <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
            <div className="grid gap-0.5">
              <Label className="text-sm">启用候补</Label>
              <p className="text-muted-foreground text-xs">默认关闭。关闭时不追加全局候补；任务独立配置的模型链保持有效。</p>
            </div>
            <Switch
              checked={enabled}
              disabled={busy}
              onCheckedChange={(v) => void toggle({ llm_pool_enabled: v })}
              aria-label="LLM 候补开关"
            />
          </div>

          {enabled && (
            <>
              <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
                <div className="grid gap-0.5">
                  <Label className="text-sm">指定模型失败时也兜底</Label>
                  <p className="text-muted-foreground text-xs">
                    默认关闭：Agent 或任务指定了某个配置就只用它，失败即失败（不会悄悄换成别的模型）。
                    开启后，角色绑定或任务单配置失败时可使用全局候补；显式会话模型和任务专用模型链保持原设置。
                  </p>
                </div>
                <Switch
                  checked={pool?.bind_fallback ?? false}
                  disabled={busy}
                  onCheckedChange={(v) => void toggle({ llm_pool_bind_fallback: v })}
                  aria-label="绑定配置失败兜底开关"
                />
              </div>

              <Separator />

              <div className="grid gap-2">
                <div className="flex items-center justify-between">
                  <Label className="text-sm">候补顺序</Label>
                </div>
                {inChain.length < 2 && (
                  <p className="text-muted-foreground text-xs">
                    当前只有 {inChain.length} 个可用配置，候补不会生效——至少需要 2 个已填 API Key 且参与候补的配置。
                  </p>
                )}
                {chain.map((m) => {
                  const excluded = m.excluded && !m.active;
                  const order = excluded ? null : inChain.findIndex((x) => x.profile_id === m.profile_id) + 1;
                  return (
                    <div
                      key={m.profile_id}
                      className={cn(
                        "grid gap-1 rounded-lg border p-2.5 text-sm",
                        excluded && "opacity-55",
                      )}
                    >
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="w-5 shrink-0 text-center font-mono text-muted-foreground text-xs">
                          {order ?? "—"}
                        </span>
                        <span className="font-medium">{m.name}</span>
                        {m.active && (
                          <Badge variant="outline" className="border-amber-400/50 text-amber-500">
                            激活
                          </Badge>
                        )}
                        {excluded && <Badge variant="outline">不参与候补</Badge>}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 pl-7 text-muted-foreground text-xs">
                        <code className="truncate font-mono">{m.model}</code>
                        {!m.active && <span>优先级 {m.priority}</span>}
                      </div>
                    </div>
                  );
                })}
                {chain.length === 0 && (
                  <div className="rounded-lg border border-dashed p-4 text-center text-muted-foreground text-sm">
                    暂无配置
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-dashed p-3 text-muted-foreground text-xs leading-relaxed">
                激活配置为第 1 顺位，其余按优先级从高到低（在各配置里设置）。暂时故障按重试策略重试，
                重试耗尽或遇到余额、密钥等确定性故障后尝试下一个配置。绑定的配置默认不追加全局候补，
                可通过上方兜底开关启用；任务独立模型链按任务配置执行。
              </div>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 模型配置抽屉（新建 / 编辑共用同一套表单）
// ─────────────────────────────────────────────────────────────────────────────

function ProfileSheet({
  profile,
  open,
  onOpenChange,
  onSaved,
}: {
  profile: LLMProfile | null; // null = 新建
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onSaved: (id: string) => void;
}) {
  const isNew = !profile;
  const [name, setName] = React.useState("");
  const [format, setFormat] = React.useState<"anthropic" | "openai" | "openai-responses">("anthropic");
  const [model, setModel] = React.useState("");
  const [baseUrl, setBaseUrl] = React.useState("");
  const [tls, setTLS] = React.useState<NonNullable<LLMProfile["tls"]>>({});
  const [showTLS, setShowTLS] = React.useState(false);
  const tlsConfigured = !!(tls.system || tls.serverName || tls.ca);
  const listRequest = React.useRef(0);
  const [manualProxy, setManualProxy] = React.useState("");
  const [useEnvProxy, setUseEnvProxy] = React.useState(false);
  const proxy = useEnvProxy ? "env" : manualProxy;
  const [apiKey, setApiKey] = React.useState("");
  const [keyHint, setKeyHint] = React.useState("");
  const [rps, setRps] = React.useState("0");
  const [rpm, setRpm] = React.useState("0");
  const [cw, setCw] = React.useState("0"); // 0 自动识别
  const [thinkingType, setThinkingType] = React.useState(NONE);
  const [effort, setEffort] = React.useState(NONE);
  const [priority, setPriority] = React.useState("0"); // 候补顺位;越大越先
  const [poolExclude, setPoolExclude] = React.useState(false);
  const [supportsImages,setSupportsImages]=React.useState(false);
  const [streaming, setStreaming] = React.useState(true); // true=流式(默认);false=非流式
  const [maxTokens, setMaxTokens] = React.useState("0"); // 0 使用平台默认预算，检测值仅作能力上限。
  const [tokenMode, setTokenMode] = React.useState<'default' | 'custom'>('default');
  const [detection, setDetection] = React.useState<{key: string; value: number | null; window?: AutomaticWindow; source?: string; error?: string} | null>(null);
  const [detecting, setDetecting] = React.useState(false);
  const [detectNonce, setDetectNonce] = React.useState(0);
  const [maxTokensField, setMaxTokensField] = React.useState(NONE); // 上限用哪个字段名;NONE=max_tokens
  const [sessionHeaderKey, setSessionHeaderKey] = React.useState(""); // 自定义会话头名;空=不发送
  const [retry, setRetry] = React.useState<LLMRetryOverride>(ZERO_OVERRIDE); // 本配置的重试覆盖;全 0=跟随全局
  const [testing, setTesting] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [models, setModels] = React.useState<string[]>([]);
  const [loadingModels, setLoadingModels] = React.useState(false);
  const [modelsOpen, setModelsOpen] = React.useState(false);

  // 每次打开时从传入的 profile 灌一遍表单（新建则重置为默认值）。抽屉关掉再打开
  // 就是一次干净的开始，不会留下上一个配置的残影。
  React.useEffect(() => {
    if (!open) return;
    setName(profile?.name ?? "");
    setFormat(profile?.format === "openai" || profile?.format === "openai-responses" ? profile.format : "anthropic");
    setModel(profile?.model ?? "");
    setBaseUrl(profile?.base_url ?? "");
    setTLS(profile?.tls ?? {});
    setShowTLS(!!(profile?.tls?.system || profile?.tls?.serverName || profile?.tls?.ca));
    setUseEnvProxy(profile?.proxy === "env");
    setManualProxy(profile?.proxy === "env" ? "" : profile?.proxy ?? "");
    setRps(String(profile?.rate_per_second ?? 0));
    setRpm(String(profile?.rate_per_minute ?? 0));
    setCw(String(profile?.context_window_k ?? 0));
    const legacy=profile?.thinking_type && !['enabled','disabled'].includes(profile.thinking_type);
    setThinkingType(profile?.reasoning_effort==='off'?'disabled':legacy ? (profile.thinking_type==='off'?'disabled':'enabled') : fromStore(profile?.thinking_type));
    const priorEffort=profile?.reasoning_effort || (legacy && profile?.thinking_type!=='off'?profile?.thinking_type:'');
    const deepseek=/^deepseek-(?:flash|v4(?:\.1)?-(?:flash|pro))$/i.test(profile?.model??'');
    setEffort(fromStore(priorEffort==='off'?'':deepseek ? ({minimal:'low',medium:'high',xhigh:'high',ultra:'max'}[priorEffort??'']??priorEffort) : priorEffort));
    setPriority(String(profile?.priority ?? 0));
    setPoolExclude(profile?.pool_exclude ?? false);
    setStreaming(profile?.streaming ?? true);
    setSupportsImages(profile?.supports_images??false);
    setMaxTokens(String(profile?.max_tokens ?? 0));
    setTokenMode((profile?.max_tokens ?? 0) > 0 ? 'custom' : 'default');
    setDetection(null);
    setDetectNonce(0);
    setMaxTokensField(fromStore(profile?.max_tokens_field));
    setSessionHeaderKey(profile?.session_header_key ?? "");
    setRetry(profile?.retry ?? ZERO_OVERRIDE);
    setApiKey("");
    setKeyHint(profile?.api_key_hint ?? "");
    setModels([]);
    setModelsOpen(false);
  }, [open, profile]);

  React.useEffect(() => {
    const deepseek=/^deepseek-(?:flash|v4(?:\.1)?-(?:flash|pro))$/i.test(model.trim());
    setEffort(current => deepseek
      ? ({minimal:'low',medium:'high',xhigh:'high',ultra:'max'}[current]??current)
      : current==='max'?'xhigh':current);
  }, [model]);

  const profileId = profile ? Number(profile.id) : undefined;
  const routeKey = JSON.stringify([format, baseUrl, proxy.trim(), apiKey.trim(), profileId, tls]);
  React.useEffect(() => {
    listRequest.current++;
    setLoadingModels(false);
    setModels([]);
    setModelsOpen(false);
  }, [routeKey, open]);
  const detectionKey = JSON.stringify([model.trim(), routeKey]);
  const activeDetection = detection?.key === detectionKey ? detection : null;
  const sameProfile = profile && profile.model === model.trim() && profile.format === format &&
    !!profile.tls?.system === !!tls.system && (profile.tls?.ca ?? '') === (tls.ca ?? '').trim() &&
    (profile.tls?.serverName ?? '') === (tls.serverName ?? '').trim().toLowerCase() &&
    (profile.base_url ?? '') === baseUrl && (profile.proxy ?? '') === proxy.trim() && !apiKey.trim();
  const cachedMaxTokens = sameProfile ? profile.detected_max_tokens || 0 : 0;
  const detectedMaxTokens = activeDetection?.value ?? cachedMaxTokens;
  const automatic = activeDetection?.window ?? (sameProfile ? profile.effective?.automaticWindow : undefined);
  const previewReading = automatic && (automatic.source === 'provider' || automatic.source === 'metadata')
    ? automatic.tokens : undefined;
  const customWindow = Number(cw) > 0;
  const invalidWindow = !Number.isSafeInteger(Number(cw)) || Number(cw) < 0 || Number(cw) > 16777;

  React.useEffect(() => {
    if (!open || !model.trim() || !baseUrl.trim()) { setDetecting(false); return; }
    let cancelled = false;
    const timer = setTimeout(async () => {
      setDetecting(true);
      try {
        const result = await api.detectLLMOutputLimit({format, tls, model: model.trim(), base_url: baseUrl,
          api_key: apiKey.trim(), proxy: proxy.trim(), profile_id: profileId, refresh: detectNonce > 0});
        if (!cancelled) setDetection({key: detectionKey, value: result.max_tokens, window: result.automatic_window, source: result.source,
          error: result.ok ? undefined : result.error});
      } catch (error) {
        if (!cancelled) setDetection({key: detectionKey, value: null, error: (error as Error).message});
      } finally {
        if (!cancelled) setDetecting(false);
      }
    }, 500);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [open, detectionKey, detectNonce, format, model, baseUrl, apiKey, proxy, profileId, tls]);

  async function loadModels() {
    if (loadingModels) return;
    const request = ++listRequest.current;
    setLoadingModels(true);
    setModels([]);
    try {
      const r = await api.fetchLLMModels(format, baseUrl, apiKey, proxy, profileId, tls);
      if (request !== listRequest.current) return;
      if (r.ok && r.models && r.models.length > 0) {
        setModels(r.models);
        setModelsOpen(true);
        toast.success(`已加载 ${r.models.length} 个模型`);
      } else {
        toast.error(`加载模型失败：${r.error ?? "未获取到模型"}`);
      }
    } catch (e) {
      if (request !== listRequest.current) return;
      toast.error(`加载模型出错：${(e as Error).message}`);
    } finally {
      if (request === listRequest.current) setLoadingModels(false);
    }
  }

  async function previewConfiguration() {
    try {
      const r=await api.previewLLM({model,format,tls,base_url:baseUrl,thinking_type:toStore(thinkingType),reasoning_effort:toStore(effort),context_window_k:Number(cw),detected_context_window:previewReading,max_tokens:tokenMode === 'custom' ? Number(maxTokens) : 0,detected_max_tokens:detectedMaxTokens,
        max_tokens_field:format==='openai'?toStore(maxTokensField):'',streaming,supports_images:supportsImages,rate_per_second:Number(rps),rate_per_minute:Number(rpm),session_header_key:sessionHeaderKey.trim(),proxy:proxy.trim()});
      toast.info('实际配置 · 下次会话装配生效', {description:`思考：${r.mode==='disabled'?'关闭':r.mode==='default'?'供应商默认':r.effort}；窗口 ${r.contextWindow.toLocaleString()} Token；输出上限 ${r.outputLimit??'供应商默认'}；字段 ${r.outputField}；${r.streaming?'流式':'非流式'}；请求间隔至少 ${Math.ceil(r.minRequestIntervalMs)}ms。`});
    } catch(e) {toast.error(`配置无效：${(e as Error).message}`);}
  }

  async function testConnection() {
    if (testing) return;
    setTesting(true);
    try {
      // 用配置实际会跑的思考参数来测，这样不支持该字段的模型在这里就失败，
      // 而不是等到跑任务时才炸。传 profile id：Key 输入框留空时用已存的 Key。
      const r = await api.testLLM(
        format,
        model,
        baseUrl,
        apiKey,
        proxy,
        toStore(thinkingType),
        toStore(effort),
        profileId,
        streaming,
        sessionHeaderKey.trim(),
        {tls,context_window_k:Number(cw),detected_context_window:previewReading,max_tokens:tokenMode === 'custom' ? Number(maxTokens) : 0,detected_max_tokens:detectedMaxTokens,max_tokens_field:format==='openai'?toStore(maxTokensField):'',supports_images:supportsImages},
      );
      // 回复内容一并展示：看得见模型确实说了话，才算和会话里跑通是一回事。
      if (r.ok)
        (r.tool_constraints?.status==='probe_passed'?toast.success:toast.warning)(`连接成功 · ${r.latency_ms ?? "?"}ms · ${r.model ?? model}`, {
          description: r.diagnostic??`文本连通性通过；工具参数约束尚未验证。${r.reply ? `回复：${r.reply}` : ""}`,
          duration:12000,
        });
      else toast.error(`连接失败：${r.error ?? "未知"}`);
    } catch (e) {
      toast.error(`测试出错：${(e as Error).message}`);
    } finally {
      setTesting(false);
    }
  }

  async function save() {
    if (!name.trim() || !model.trim()) {
      toast.error("请填写名称与模型");
      return;
    }
    if (invalidWindow) {
      toast.error('上下文窗口请输入 0 到 16,777 之间的整数');
      return;
    }
    if (tokenMode === 'custom' && (!Number.isSafeInteger(Number(maxTokens)) || Number(maxTokens) <= 0)) {
      toast.error('自定义输出上限必须是大于 0 的整数');
      return;
    }
    if (saving) return;
    setSaving(true);
    try {
      const { id } = await api.saveLLMProfile({
        ...(profile ? { id: Number(profile.id) } : {}),
        name: name.trim(),
        format,
        model: model.trim(),
        base_url: baseUrl,
        tls,
        proxy: proxy.trim(),
        api_key: apiKey,
        rate_per_second: Number(rps) || 0,
        rate_per_minute: Number(rpm) || 0,
        context_window_k: Number(cw) || 0,
        thinking_type: toStore(thinkingType),
        reasoning_effort: toStore(effort),
        priority: Number(priority) || 0,
        pool_exclude: poolExclude,
        streaming,
        supports_images:supportsImages,
        max_tokens: tokenMode === 'custom' ? Number(maxTokens) : 0,
        detected_max_tokens: detectedMaxTokens,
        // 字段名开关只对 openai(Chat Completions) 有意义，其它格式一律回落到默认；
        // 后端也会再做一次同样的归一化，这里只是别让 UI 送出自相矛盾的值。
        max_tokens_field: format === "openai" ? toStore(maxTokensField) : "",
        session_header_key: sessionHeaderKey.trim(),
        retry: {connect:retry.connect},
      });
      if (isNew) toast.success(`已新建：${name.trim()}（在卡片上「设为激活」以启用）`);
      else toast.success(profile?.is_default ? "已保存，下次会话装配生效；运行中的会话保持原参数" : "已保存");
      onSaved(String(id));
      onOpenChange(false);
    } catch (e) {
      toast.error(`保存失败：${(e as Error).message}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex flex-col gap-0 p-0 data-[side=right]:w-full data-[side=right]:min-w-0 data-[side=right]:sm:max-w-xl"
      >
        <SheetHeader className="px-4">
          <SheetTitle className="flex items-center gap-2">
            {isNew ? "新建模型配置" : `编辑：${profile?.name}`}
            {profile?.is_default && (
              <Badge variant="outline" className="border-amber-400/50 text-amber-500">
                激活中
              </Badge>
            )}
          </SheetTitle>
          <SheetDescription>
            {isNew
              ? "新建后不会自动激活，请在卡片上「设为激活」以启用。"
              : "保存后在下一次会话装配时生效；正在运行的会话保留本轮配置。"}
          </SheetDescription>
        </SheetHeader>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto px-4 pb-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-2">
              <Label htmlFor="p-name">名称</Label>
              <Input
                id="p-name"
                placeholder="例如：OpenAI 生产"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="grid gap-2">
              <Label>格式</Label>
              <Select value={format} onValueChange={(v) => setFormat(v as "anthropic" | "openai" | "openai-responses")}>
                <SelectTrigger>
                  <SelectValue placeholder="选择格式" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="anthropic">Anthropic</SelectItem>
                  <SelectItem value="openai">OpenAI (Chat Completions)</SelectItem>
                  <SelectItem value="openai-responses">OpenAI (Responses API)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="p-model">模型</Label>
            <div className="flex gap-2">
              <Input
                id="p-model"
                className="font-mono"
                placeholder="claude-opus-4-8"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
              {/* modal: 这个 Popover 的内容被 portal 到 <body>，在 Sheet 的滚动锁之外，
                  不加 modal 时列表能渲染却滚不动。modal 让它自己持有最上层滚动锁。 */}
              <Popover open={modelsOpen} onOpenChange={setModelsOpen} modal>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="shrink-0"
                    disabled={loadingModels}
                    onClick={loadModels}
                    title="从 API 加载可用模型"
                  >
                    {loadingModels ? <Loader2Icon className="animate-spin" /> : <RefreshCwIcon />}
                  </Button>
                </PopoverTrigger>
                {models.length > 0 && (
                  <PopoverContent className="max-h-72 w-72 gap-0 overflow-y-auto overscroll-contain p-1" align="end">
                    {models.map((m) => (
                      <button
                        key={m}
                        type="button"
                        className="w-full shrink-0 rounded-md px-2 py-1.5 text-left font-mono text-xs hover:bg-accent hover:text-accent-foreground"
                        onClick={() => {
                          setModel(m);
                          setModelsOpen(false);
                        }}
                      >
                        {m}
                      </button>
                    ))}
                  </PopoverContent>
                )}
              </Popover>
            </div>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="p-base-url">Base URL（可选）</Label>
            <Input
              id="p-base-url"
              className="font-mono"
              placeholder="https://api.openai.com/v1"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </div>

          {(/^https:/i.test(baseUrl.trim()) || tlsConfigured) && (
            <details open={showTLS} onToggle={event => setShowTLS(event.currentTarget.open)}>
              <summary className="cursor-pointer text-sm font-medium">
                HTTPS 证书{tlsConfigured ? " · 已自定义" : "（可选）"}
              </summary>
              <FieldGroup className="mt-3 gap-4">
                <Field>
                  <FieldLabel htmlFor="p-system-ca" className="justify-between">
                    信任服务端系统证书
                    <Switch id="p-system-ca" checked={!!tls.system}
                      onCheckedChange={system => setTLS(current => ({...current, system}))} />
                  </FieldLabel>
                  <FieldDescription>适用于已在 Fate 所在系统安装根证书的内网服务或代理。</FieldDescription>
                </Field>
                <Field>
                  <FieldLabel htmlFor="p-tls-name">证书域名</FieldLabel>
                  <Input id="p-tls-name" placeholder="model.example.com" autoComplete="off"
                    value={tls.serverName ?? ""}
                    onChange={event => setTLS({...tls, serverName:event.target.value})} />
                  <FieldDescription>仅在用 IP 连接时填写服务商确认的域名。用于证书校验、SNI 和 Host，连接仍使用原 IP。</FieldDescription>
                </Field>
                <Field>
                  <FieldLabel htmlFor="p-tls-ca">模型 CA 或自签名证书（PEM）</FieldLabel>
                  <Textarea id="p-tls-ca" className="max-h-40" rows={3} spellCheck={false}
                    placeholder="-----BEGIN CERTIFICATE-----" value={tls.ca ?? ""}
                    onChange={event => {
                      const ca = event.target.value;
                      if (/PRIVATE KEY/i.test(ca)) return toast.error("请勿粘贴私钥，只需公钥证书");
                      setTLS({...tls,ca});
                    }} />
                  <FieldDescription>仅粘贴从可信渠道核实过的公钥证书。只对当前模型配置生效，仍会校验名称和有效期。</FieldDescription>
                </Field>
              </FieldGroup>
            </details>
          )}

          <div className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium">模型代理</span>
              <Label htmlFor="p-env-proxy" className="text-xs">
                使用服务环境代理
                <Switch id="p-env-proxy" checked={useEnvProxy} onCheckedChange={setUseEnvProxy}
                  disabled={loadingModels || testing || saving} />
              </Label>
            </div>
            {!useEnvProxy && (
              <Input
                id="p-proxy"
                aria-label="模型代理地址"
                className="font-mono"
                placeholder="留空直连，或填写 http://127.0.0.1:7890"
                value={manualProxy}
                onChange={(e) => setManualProxy(e.target.value)}
              />
            )}
            <p className="text-muted-foreground text-xs">
              {useEnvProxy
                ? "仅读取 Fate 服务进程的 HTTP_PROXY、HTTPS_PROXY 或 ALL_PROXY，遵循 NO_PROXY。环境代理支持 HTTP 和 HTTPS。"
                : "仅用于此模型配置，支持 HTTP、HTTPS、SOCKS5 和 SOCKS5H。账号密码中的特殊字符需 URL 编码。"}
            </p>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="p-session-header">自定义会话头（可选）</Label>
            <Input
              id="p-session-header"
              className="font-mono"
              placeholder="如 x-session-id（留空=不发送）"
              value={sessionHeaderKey}
              onChange={(e) => setSessionHeaderKey(e.target.value)}
            />
            <p className="text-muted-foreground text-xs">
              填写头名后，每次请求都会带上这个 HTTP 头，头值自动填为 <b>当前会话的 session id</b>（chat 会话如
              conv-12、worker 如 exp3-worker-i87）。用于按 session-id 头做提示缓存 /
              粘性路由的网关；同一会话多轮稳定、不同会话互不相同。留空则不发送。
            </p>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="p-api-key">API Key</Label>
            <Input
              id="p-api-key"
              type="password"
              placeholder={keyHint ? `已设置（${keyHint}），留空保持不变` : "sk-…"}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <div className="grid gap-2">
              <Label htmlFor="p-rps">每秒限速</Label>
              <Input id="p-rps" type="number" min={0} value={rps} onChange={(e) => setRps(e.target.value)} />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="p-rpm">每分钟限速</Label>
              <Input id="p-rpm" type="number" min={0} value={rpm} onChange={(e) => setRpm(e.target.value)} />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="p-cw">上下文窗口（K）</Label>
              <Input
                id="p-cw"
                type="number"
                min={0}
                max={16777}
                aria-invalid={invalidWindow}
                aria-describedby="p-cw-description"
                value={cw}
                onChange={(e) => setCw(e.target.value)}
                placeholder="0 自动识别"
              />
            </div>
          </div>
          <div id="p-cw-description" className="flex flex-col gap-1 text-muted-foreground text-xs">
            <div className="flex flex-wrap items-center gap-2" aria-live="polite">
              {invalidWindow ? <span className="text-destructive">请输入 0 到 16,777 之间的整数</span> : <>
                {customWindow && <Badge variant="secondary">自定义 {(Number(cw) * 1000).toLocaleString()} Token</Badge>}
                {automatic
                  ? <span>{customWindow ? "自动识别参考" : "生效窗口"} {automatic.tokens.toLocaleString()} Token · {WINDOW_SOURCES[automatic.source]}</span>
                  : <span>{detecting ? "正在识别上下文窗口…" : "填写模型和服务地址后自动识别"}</span>}
              </>}
              {(customWindow || invalidWindow) && <Button type="button" size="sm" variant="link" onClick={() => setCw("0")}>恢复自动</Button>}
            </div>
            <span>填 0 自动识别，正整数优先使用自定义值。1 K 等于 1,000 Token。自定义值无法扩大服务商的实际窗口。</span>
            <span>限速填 0 表示不限，同一配置由各 Agent 共享。</span>
          </div>

          <div className="grid gap-3 rounded-lg border p-3">
            <div className="flex flex-col items-stretch gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="grid gap-0.5">
                <Label htmlFor="p-priority" className="text-sm">
                  候补优先级
                </Label>
                <p className="text-muted-foreground text-xs">
                  数字越大越先被选中；激活配置恒为第 1 顺位，与本值无关。同优先级按配置编号固定排序，不轮转、不分摊额度。
                </p>
              </div>
              <Input
                id="p-priority"
                type="number"
                className="w-24 shrink-0"
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
              />
            </div>
            <div className="flex flex-col items-stretch gap-4 border-t pt-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="grid gap-0.5">
                <Label className="text-sm">不参与候补</Label>
                <p className="text-muted-foreground text-xs">
                  开启后不会被当作故障转移目标（仍可被 Agent / 任务显式指定使用）。 适合「只给某个 Agent
                  专用、不希望别人失败时烧掉」的昂贵配置。
                </p>
              </div>
              <Switch checked={poolExclude} onCheckedChange={setPoolExclude} aria-label="不参与候补" />
            </div>
            <div className="flex flex-col items-stretch gap-4 border-t pt-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="grid gap-0.5">
                <Label className="text-sm">流式输出 · streaming</Label>
                <p className="text-muted-foreground text-xs">
                  开启（默认）走流式 SSE，有运行中实时正文和推理增量；Token 在供应商返回用量后更新。 关闭则走真·非流式（stream:false，
                  一次性返回完整响应）——可绕开部分网关糟糕的 SSE 实现（空帧 / 思考字段丢帧），
                  代价是失去运行中的实时进度。
                </p>
              </div>
              <Switch checked={streaming} onCheckedChange={setStreaming} aria-label="流式输出" />
            </div>
            <FieldGroup><Field orientation="horizontal"><FieldLabel htmlFor="model-images">模型支持图片输入</FieldLabel><Switch id="model-images" checked={supportsImages} onCheckedChange={setSupportsImages} /></Field></FieldGroup>
            <div>
            </div>
          </div>

          <div className="grid gap-3 rounded-lg border p-3">
            <div className="flex items-center justify-between gap-3">
              <div className="grid gap-0.5">
                <Label className="text-sm">模型输出上限 · max_tokens</Label>
                <p className="text-muted-foreground text-xs">{detecting ? '正在查询模型元数据…' : activeDetection?.error
                  ? `检测失败：${activeDetection.error}${cachedMaxTokens > 0 ? `；保留已保存值 ${cachedMaxTokens.toLocaleString()}` : ''}` : detectedMaxTokens > 0
                  ? `检测到 ${detectedMaxTokens.toLocaleString()} tokens${activeDetection?.source ? ` · ${activeDetection.source}` : ' · 已保存结果'}`
                  : '供应商未提供输出上限，当前值未知'}</p>
              </div>
              <Button type="button" variant="ghost" size="icon" title="重新检测上下文窗口和输出上限" aria-label="重新检测上下文窗口和输出上限"
                disabled={detecting || !model.trim() || !baseUrl.trim()} onClick={() => setDetectNonce(value => value + 1)}>
                <RefreshCwIcon className={cn('size-4', detecting && 'animate-spin')} />
              </Button>
            </div>
            <Tabs value={tokenMode} onValueChange={value => setTokenMode(value as 'default' | 'custom')}>
              <TabsList className="w-full">
                <TabsTrigger value="default" className="flex-1">平台默认</TabsTrigger>
                <TabsTrigger value="custom" className="flex-1">自定义</TabsTrigger>
              </TabsList>
            </Tabs>
            {tokenMode === 'custom' && <div className="grid gap-1.5">
              <Label htmlFor="p-max-tokens" className="text-xs">单次回复输出上限</Label>
              <Input id="p-max-tokens" type="number" min={1} step={1} value={maxTokens}
                onChange={event => setMaxTokens(event.target.value)} placeholder="输入 token 数" />
            </div>}
            <p className="text-muted-foreground text-xs">未自定义时，关闭思考的请求默认最多 8,192 token；启用思考（含 DeepSeek 默认思考）时，最多为上下文窗口的四分之一，且不超过 32,768 token，供推理和正文共同使用。摘要最多 8,192 token。检测值较小时取较小值，自定义上限约束所有请求。</p>
            <div className="flex flex-col items-stretch gap-4 border-t pt-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="grid gap-0.5">
                <Label className="text-sm">上限字段名</Label>
                <p className="text-muted-foreground text-xs">{MAX_TOKENS_FIELD_HINTS[format]}</p>
              </div>
              <Select
                value={format === "openai" ? maxTokensField : NONE}
                onValueChange={setMaxTokensField}
                disabled={format !== "openai"}
              >
                <SelectTrigger className="w-full shrink-0 sm:w-56">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MAX_TOKENS_FIELDS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid gap-3 rounded-lg border p-3">
            <div className="flex flex-col items-stretch gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="grid gap-0.5">
                <Label className="text-sm">思考开关 · thinking.type</Label>
                <p className="text-muted-foreground text-xs">
                  关闭优先于强度。DeepSeek 默认跟随供应商（开启、高强度）；显式关闭发送关闭参数。摘要请求独立关闭思考。
                </p>
              </div>
              <Select value={thinkingType} onValueChange={setThinkingType}>
                <SelectTrigger className="w-32 shrink-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {THINKING_TYPES.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col items-stretch gap-4 border-t pt-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="grid gap-0.5">
                <Label className="text-sm">思考强度 · reasoning_effort</Label>
                <p className="text-muted-foreground text-xs">
                  DeepSeek 使用 low/high/max；旧 medium/xhigh 映射为 high。Anthropic 接口发送 output_config.effort，关闭思考时不发送强度。其他模型由原生 SDK 适配，需供应商支持。
                </p>
              </div>
              <Select disabled={thinkingType==="disabled"} value={effort} onValueChange={setEffort}>
                <SelectTrigger className="w-32 shrink-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {EFFORT_LEVELS.filter(o => /^deepseek-(?:flash|v4(?:\.1)?-(?:flash|pro))$/i.test(model) ? [NONE,'low','high','max'].includes(o.value) : o.value!=='max').map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <ProfileRetryFields value={retry} onChange={setRetry} />
        </div>

        <div className="flex flex-wrap gap-2 border-t px-4 py-3">
          <Button variant="outline" onClick={previewConfiguration}>预览实际配置</Button>
          <Button variant="outline" onClick={testConnection} disabled={testing}>
            {testing ? <Loader2Icon className="animate-spin" /> : <PlugZapIcon />}
            {testing ? "测试中…" : "测试连接与工具约束"}
          </Button>
          <Button onClick={save} disabled={saving} className="flex-1">
            {saving && <Loader2Icon className="animate-spin" />}
            {!saving && (isNew ? <PlusIcon /> : <SaveIcon />)}
            {isNew ? "新建" : "保存"}
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}

// ─────────────────────────────────────────────────────────────────────────────

export default function LLMPage() {
  const [profiles, setProfiles] = React.useState<LLMProfile[]>([]);
  const [deleting, setDeleting] = React.useState<Set<string>>(new Set());
  const { checks, running, checkAll, invalidate, available, unavailable, total } = useModelChecks();
  const [pool, setPool] = React.useState<LLMPoolStatus | null>(null);
  const [poolOpen, setPoolOpen] = React.useState(false);
  // 抽屉的开关和内容分开存：关闭时 editing 保持不变，否则关闭动画期间标题会从
  // 「编辑 X」闪成「新建」。editing = null 表示新建。
  const [editOpen, setEditOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<LLMProfile | null>(null);
  const openEditor = React.useCallback((p: LLMProfile | null) => {
    setEditing(p);
    setEditOpen(true);
  }, []);

  const loadPool = React.useCallback(async () => {
    try {
      setPool(await api.llmPool());
    } catch {
      /* ignore */
    }
  }, []);

  const load = React.useCallback(async () => {
    try {
      setProfiles(await api.llmProfiles());
    } catch {
      /* ignore */
    }
    await loadPool();
  }, [loadPool]);

  React.useEffect(() => {
    void load();
  }, [load]);

  async function activate(id: string, name: string) {
    try {
      await api.activateLLMProfile(id);
      toast.success(`已激活：${name}`);
      await load();
    } catch (e) {
      toast.error(`激活失败：${(e as Error).message}`);
    }
  }

  async function remove(p: LLMProfile) {
    if (deleting.has(p.id)) return;
    if (p.is_default) {
      toast.error("无法删除当前激活的配置");
      return;
    }
    setDeleting(current => new Set(current).add(p.id));
    try {
      await api.deleteLLMProfile(p.id);
      invalidate(p.id);
      setProfiles(current => current.filter(profile => profile.id !== p.id));
      toast.success(`已删除：${p.name}`);
      await loadPool();
    } catch (e) {
      toast.error(`删除失败：${(e as Error).message}`);
      await load();
    } finally {
      setDeleting(current => {
        const next = new Set(current);
        next.delete(p.id);
        return next;
      });
    }
  }

  const poolOn = pool?.enabled ?? false;

  return (
    <div className="flex flex-1 flex-col gap-4 md:gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => setPoolOpen(true)}>
            <ZapIcon /> 候补配置
            {poolOn && (
              <Badge variant="outline" className="ml-1 border-emerald-500/50 text-emerald-600 dark:text-emerald-400">
                已开启
              </Badge>
            )}
          </Button>
          <Button size="sm" variant="outline" onClick={() => openEditor(null)}>
            <PlusIcon /> 新建
          </Button>
          <Button
            size="sm"
            variant="outline"
            title="向所有已保存的模型发送文本连接测试，可能产生少量费用"
            disabled={running || !profiles.length}
            onClick={() => void checkAll(profiles)}
          >
            {running ? <Spinner data-icon="inline-start" aria-hidden /> : <PlugZapIcon data-icon="inline-start" />}
            {running ? `检测中 ${available + unavailable}/${total}` : "一键检测"}
          </Button>
        </div>
        <div role="status" className="flex items-center gap-2 text-muted-foreground text-sm tabular-nums">
          {total > 0 && <>
            <span>可用 {available}</span>
            <span className={cn(unavailable > 0 && "text-destructive")}>不可用 {unavailable}</span>
          </>}
        </div>
      </div>

      <Tabs defaultValue="profiles" className="flex-1">
        <TabsList>
          <TabsTrigger value="profiles">模型配置</TabsTrigger>
          <TabsTrigger value="retry">重试与退避</TabsTrigger>
        </TabsList>

        <TabsContent value="profiles" className="mt-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {profiles.map((p) => {
              const removing = deleting.has(p.id);
              const check = checks[p.id];
              const failed = check?.state === "unavailable";
              return (
                // biome-ignore lint/a11y/useSemanticElements: 卡片内含自己的操作按钮，用原生 <button> 会造成按钮嵌套（非法 HTML）
                <Card
                  key={p.id}
                  role="button"
                  tabIndex={removing ? -1 : 0}
                  aria-busy={removing}
                  onClick={() => !removing && openEditor(p)}
                  onKeyDown={(e) => {
                    if (removing || e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      openEditor(p);
                    }
                  }}
                  className={cn(
                    "cursor-pointer gap-0 py-4 outline-none transition-colors hover:border-foreground/30",
                    p.is_default && !failed && "border-amber-400/50 bg-amber-400/5",
                    failed && "bg-(--status-error)/10 ring-(--status-error)/40",
                  )}
                >
                  <CardContent className="flex min-w-0 flex-1 flex-col gap-2 px-4">
                    <div className="flex items-start gap-2">
                      <StarIcon
                        className={cn(
                          "mt-0.5 size-4 shrink-0",
                          p.is_default ? "fill-amber-400 text-amber-400" : "text-muted-foreground",
                        )}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate font-medium text-sm">{p.name}</span>
                          <Badge variant="outline" className="uppercase">
                            {p.format}
                          </Badge>
                          <div className="ml-auto">
                            <ConfigurationStatus profile={p} check={check} />
                          </div>
                        </div>
                        <code className="mt-1 block truncate font-mono text-muted-foreground text-xs">{p.model}</code>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-x-3 gap-y-0.5 pl-6 text-muted-foreground text-xs">
                      {p.effective?.contextWindowSource && (
                        <span>窗口 {p.effective.contextWindow.toLocaleString()} Token · {WINDOW_SOURCES[p.effective.contextWindowSource]}</span>
                      )}
                      {p.api_key_hint && <span>{p.api_key_hint}</span>}
                      <span>
                        {p.rate_per_second}/s · {p.rate_per_minute}/min
                      </span>
                      {p.proxy && <span className="truncate">{p.proxy === "env" ? "服务环境代理" : `代理 ${p.proxy}`}</span>}
                      {p.reasoning_effort && (
                        <span>思考 {p.reasoning_effort === "off" ? "关" : p.reasoning_effort}</span>
                      )}
                      {/* 候补相关的两个字段只在候补开着时才有意义，关着时不占版面 */}
                      {poolOn &&
                        !p.is_default &&
                        (p.pool_exclude ? <span>不参与候补</span> : <span>优先级 {p.priority ?? 0}</span>)}
                    </div>

                    {failed && (
                      <p className="line-clamp-2 pl-6 text-destructive text-xs wrap-anywhere" title={check.error}>
                        {check.error}
                      </p>
                    )}
                    {check?.state==='available'&&check.constraints&&(
                      <p className="line-clamp-2 pl-6 text-muted-foreground text-xs wrap-anywhere" title={check.constraints.diagnostic}>
                        {check.constraints.diagnostic}
                      </p>
                    )}
                    <div className="mt-auto flex gap-2 pt-1">
                      <Button
                        size="sm"
                        variant="outline"
                        className="flex-1"
                        disabled={p.is_default || removing}
                        onClick={(e) => {
                          e.stopPropagation();
                          void activate(p.id, p.name);
                        }}
                      >
                        {p.is_default ? "已激活" : "设为激活"}
                      </Button>
                      <Button
                        size="icon"
                        variant="outline"
                        disabled={p.is_default || removing}
                        aria-label={removing ? "正在删除配置" : "删除配置"}
                        title={p.is_default ? "请先激活其他模型配置" : removing ? "正在删除配置" : "删除配置"}
                        onClick={(e) => {
                          e.stopPropagation();
                          void remove(p);
                        }}
                      >
                        {removing ? <Spinner aria-hidden /> : <Trash2Icon className="text-destructive" />}
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
            {profiles.length === 0 && (
              <div className="col-span-full rounded-lg border border-dashed p-10 text-center text-muted-foreground text-sm">
                还没有模型配置，点击右上角「新建」创建第一个。
              </div>
            )}
          </div>
        </TabsContent>

        <TabsContent value="retry" className="mt-4">
          <RetryPolicyPanel />
        </TabsContent>
      </Tabs>

      <ProfileSheet profile={editing} open={editOpen} onOpenChange={setEditOpen} onSaved={id => { invalidate(id); void load(); }} />
      <PoolSheet open={poolOpen} onOpenChange={setPoolOpen} pool={pool} onReload={loadPool} />
    </div>
  );
}
