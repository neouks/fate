"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { openSystemSettings } from "@/lib/system-settings";
import { useSettingsPanelActive } from "@/components/system-settings/panel-scope";
import { Badge } from "@/components/ui/badge";
import type {
  WebSearchSettings,
  WebSearchSettingsPatch,
  WebSearchTest,
  WebSearchSelection,
  WebSearchSource,
} from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from "@/components/ui/card";
import {
  Field,
  FieldGroup,
  FieldLabel,
  FieldDescription,
  FieldError,
  FieldSet,
  FieldLegend,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

function resultHost(url: string) {
  try {
    return new URL(url).hostname;
  } catch {
    return "未知网站";
  }
}

export default function WebSearchPanel() {
  const active = useSettingsPanelActive();
  const [settings, setSettings] = useState<WebSearchSettings | null>(null);
  const [agents, setAgents] = useState<Array<[string, string]>>([]);
  const [sources, setSources] = useState<WebSearchSource[]>([]);
  const [preferred, setPreferred] = useState<WebSearchSelection>("auto");
  const [keys, setKeys] = useState<Partial<Record<WebSearchSource, string>>>({});
  const [clearKeys, setClearKeys] = useState<WebSearchSource[]>([]);
  const [searxngURL, setSearxngURL] = useState("");
  const [domains, setDomains] = useState("");
  const [proxy, setProxy] = useState("");
  const [clearProxy, setClearProxy] = useState(false);
  const [query, setQuery] = useState("Apache Tomcat 9 维护周期");
  const [testSource, setTestSource] = useState<WebSearchSelection | "all">("auto");
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [result, setResult] = useState<WebSearchTest | null>(null);
  const label = (source: string) =>
    source === "all"
      ? "全部已配置来源"
      : source === "auto"
        ? "自动（按顺序回退）"
        : (settings?.providers.find((p) => p.id === source)?.label ?? source);
  function apply(value: WebSearchSettings) {
    setSettings(value);
    setSources(value.sources);
    setPreferred(value.default_source);
    setTestSource(value.default_source);
    setDomains((value.domain_filter ?? []).join(", "));
    setSearxngURL(value.searxng_url);
    setKeys({});
    setClearKeys([]);
    setProxy("");
    setClearProxy(false);
  }
  const load = useCallback(async () => {
    setLoadError("");
    try {
      const [value, list] = await Promise.all([api.webSearchSettings(), api.agents()]);
      apply(value);
      setAgents(list.map((a) => [a.key, a.name]));
    } catch (error) {
      setLoadError((error as Error).message);
    }
  }, []);
  useEffect(() => {
    if (active) void load();
  }, [load, active]);
  function patch(enabled: boolean): WebSearchSettingsPatch {
    return {
      web_search_enabled: enabled,
      sources,
      default_source: preferred,
      api_keys: keys,
      clear_keys: clearKeys,
      searxng_url: searxngURL,
      domain_filter: domains.split(/[,，\s]+/u).filter(Boolean),
      proxy,
      clear_proxy: clearProxy,
    };
  }
  async function save(enabled: boolean) {
    setBusy(true);
    setResult(null);
    try {
      apply(await api.saveWebSearchSettings(patch(enabled)));
      toast.success("搜索配置已保存，下次调用生效");
    } catch (error) {
      toast.error(`保存失败：${(error as Error).message}`);
    } finally {
      setBusy(false);
    }
  }
  async function test() {
    setBusy(true);
    setResult(null);
    try {
      setResult(
        await api.testWebSearch({ ...patch(settings?.web_search_enabled ?? false), query, source: testSource }),
      );
    } catch (error) {
      setResult({ ok: false, error: (error as Error).message });
    } finally {
      setBusy(false);
    }
  }
  function toggle(source: WebSearchSource, on: boolean) {
    const next = on ? [...sources, source] : sources.filter((s) => s !== source);
    setSources(next);
    setResult(null);
    if (!on && preferred === source) setPreferred("auto");
    if (!on && testSource === source) setTestSource("auto");
  }
  function move(index: number, direction: number) {
    const next = [...sources];
    [next[index], next[index + direction]] = [next[index + direction], next[index]];
    setSources(next);
    setResult(null);
  }
  const sites = [
    { name: "博客园", domain: "cnblogs.com" },
    { name: "CSDN", domain: "csdn.net" },
    { name: "GitHub", domain: "github.com" },
    { name: "Stack Overflow", domain: "stackoverflow.com" },
  ];
  const selectedDomains = domains.split(/[,，\s]+/u).filter(Boolean);
  function toggleDomain(domain: string, on: boolean) {
    setDomains(
      (on
        ? [...new Set([...selectedDomains.filter((value) => value !== `-${domain}`), domain])]
        : selectedDomains.filter((value) => value !== domain)
      ).join(", "),
    );
    setResult(null);
  }
  function ready(source: WebSearchSource) {
    return (
      source === "exa" ||
      source === "duckduckgo" ||
      (source === "searxng"
        ? !!searxngURL.trim()
        : !clearKeys.includes(source) && (!!keys[source]?.trim() || !!settings?.keys_set[source]))
    );
  }
  const disabled = busy || !settings || !!loadError;
  const invalid = !sources.length
    ? "至少启用一个搜索供应商"
    : preferred === "auto"
      ? sources.some(ready)
        ? ""
        : "没有配置完整的搜索来源"
      : ready(preferred)
        ? ""
        : `${label(preferred)} ${preferred === "searxng" ? "服务地址" : "API Key"} 未配置，请配置后启用或选择自动来源`;
  const testInvalid =
    !sources.length ||
    (testSource === "auto" || testSource === "all"
      ? !sources.some(ready)
      : !sources.includes(testSource) || !ready(testSource));
  return (
    <Card className="mb-4 break-inside-avoid md:mb-6">
      <CardHeader>
        <CardTitle>网络搜索</CardTitle>
        <CardDescription>选择搜索供应商和结果网站，配置保存后从下一次调用生效。</CardDescription>
      </CardHeader>
      <CardContent>
        <FieldGroup>
          <Field orientation="horizontal">
            <FieldLabel htmlFor="web-access-enabled">启用网络搜索</FieldLabel>
            <Switch
              id="web-access-enabled"
              checked={settings?.web_search_enabled ?? false}
              disabled={disabled || (!settings?.web_search_enabled && !!invalid)}
              onCheckedChange={(value) => void save(value)}
            />
          </Field>
          {settings?.migration_notice && <FieldDescription>{settings.migration_notice}</FieldDescription>}
          <FieldSet>
            <FieldLegend>搜索供应商</FieldLegend>
            <FieldDescription>
              只允许已启用的供应商。自动模式按下方顺序尝试；Exa 可不填 Key，DuckDuckGo 无需 Key，可用性以测试结果为准。
            </FieldDescription>
            <div className="flex flex-wrap gap-x-5 gap-y-3">
              {settings?.providers.map((provider) => (
                <FieldLabel key={provider.id} htmlFor={`web-provider-${provider.id}`}>
                  <Checkbox
                    id={`web-provider-${provider.id}`}
                    disabled={disabled}
                    checked={sources.includes(provider.id)}
                    onCheckedChange={(on) => toggle(provider.id, on === true)}
                  />
                  {provider.label}
                  <Badge variant="outline">
                    {!provider.needs_key && provider.id !== "searxng"
                      ? "无需 Key"
                      : ready(provider.id)
                        ? "已配置"
                        : "待配置"}
                  </Badge>
                </FieldLabel>
              ))}
            </div>
            <div className="flex flex-col gap-2">
              {sources.map((source, index) => (
                <div key={source} className="flex items-center gap-2">
                  <span className="flex-1 text-sm">
                    {index + 1}. {label(source)}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={disabled || index === 0}
                    aria-label={`上移 ${label(source)}`}
                    onClick={() => move(index, -1)}
                  >
                    上移
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={disabled || index === sources.length - 1}
                    aria-label={`下移 ${label(source)}`}
                    onClick={() => move(index, 1)}
                  >
                    下移
                  </Button>
                </div>
              ))}
            </div>
            {invalid && <FieldError>{invalid}</FieldError>}
          </FieldSet>
          <Field>
            <FieldLabel htmlFor="web-access-default">默认供应商</FieldLabel>
            <Select
              disabled={disabled}
              value={preferred}
              onValueChange={(value) => setPreferred(value as WebSearchSelection)}
            >
              <SelectTrigger id="web-access-default" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                <SelectGroup>
                  {["auto", ...sources].map((source) => (
                    <SelectItem key={source} value={source}>
                      {label(source)}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <FieldDescription>
              指定供应商时只使用该来源；自动模式允许失败后切换到后续来源。使用 Bing 等引擎时，选择 SearXNG
              并在自己的实例中启用对应引擎。
            </FieldDescription>
          </Field>
          <FieldSet>
            <FieldLegend>筛选结果来源网站</FieldLegend>
            <FieldDescription>可多选，返回任一已选网站的结果；全部取消且清空自定义域名时搜索全网。</FieldDescription>
            <div className="flex flex-wrap gap-4">
              {sites.map((site) => (
                <FieldLabel key={site.domain} htmlFor={`site-${site.domain}`}>
                  <Checkbox
                    id={`site-${site.domain}`}
                    disabled={disabled}
                    checked={selectedDomains.includes(site.domain)}
                    onCheckedChange={(value) => toggleDomain(site.domain, value === true)}
                  />
                  {site.name}
                </FieldLabel>
              ))}
            </div>
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              disabled={disabled || !domains.trim()}
              onClick={() => {
                setDomains("");
                setResult(null);
              }}
            >
              清除网站筛选
            </Button>
          </FieldSet>
          <Field>
            <FieldLabel htmlFor="web-access-domains">自定义来源网站 / 排除网站</FieldLabel>
            <Input
              id="web-access-domains"
              value={domains}
              disabled={disabled}
              placeholder="例如 cnblogs.com, csdn.net"
              onChange={(event) => {
                setDomains(event.target.value);
                setResult(null);
              }}
            />
            <FieldDescription>
              留空搜索全网。博客园填 cnblogs.com，CSDN 填 csdn.net，多个域名用逗号分隔，前缀 -
              表示排除。模型可按次覆盖站点；此设置不是访问权限限制。测试搜索也使用此范围。
            </FieldDescription>
          </Field>
          {sources
            .filter((source) => settings?.providers.find((p) => p.id === source)?.supports_key)
            .map((source) => (
              <Field key={source}>
                <FieldLabel htmlFor={`search-key-${source}`}>{label(source)} API Key</FieldLabel>
                <Input
                  id={`search-key-${source}`}
                  type="password"
                  autoComplete="new-password"
                  disabled={disabled || clearKeys.includes(source)}
                  value={keys[source] ?? ""}
                  placeholder={
                    settings?.keys_set[source]
                      ? "已配置，留空保留"
                      : source === "exa"
                        ? "可选，留空使用免 Key 搜索"
                        : "填写 API Key"
                  }
                  onChange={(event) => setKeys((current) => ({ ...current, [source]: event.target.value }))}
                />
                {settings?.keys_set[source] && (
                  <FieldLabel htmlFor={`clear-search-key-${source}`}>
                    <Checkbox
                      id={`clear-search-key-${source}`}
                      disabled={disabled}
                      checked={clearKeys.includes(source)}
                      onCheckedChange={(on) =>
                        setClearKeys((current) =>
                          on === true ? [...current, source] : current.filter((s) => s !== source),
                        )
                      }
                    />
                    清除已配置密钥
                  </FieldLabel>
                )}
                {source === "deepseek" && (
                  <FieldDescription>
                    未设置专用 Key 时，可复用平台已有的 DeepSeek 官方模型配置。清除后会停止复用。
                  </FieldDescription>
                )}
              </Field>
            ))}
          {sources.includes("searxng") && (
            <Field>
              <FieldLabel htmlFor="searxng-url">SearXNG 服务地址</FieldLabel>
              <Input
                id="searxng-url"
                value={searxngURL}
                disabled={disabled}
                placeholder="https://search.example.com"
                onChange={(event) => setSearxngURL(event.target.value)}
              />
              <FieldDescription>
                服务需要允许 JSON 格式搜索结果。Bing 等引擎在 SearXNG 的 settings.yml
                中启用；此处只填写实例根地址，不附加 engines 等查询参数。
              </FieldDescription>
            </Field>
          )}
          <Field>
            <FieldLabel htmlFor="web-access-proxy">搜索与抓取代理</FieldLabel>
            <Input
              id="web-access-proxy"
              type="password"
              autoComplete="new-password"
              value={proxy}
              disabled={disabled || clearProxy}
              placeholder={settings?.proxy_set ? "已配置，留空保留" : "可选：http(s):// 或 socks5h://"}
              onChange={(event) => setProxy(event.target.value)}
            />
            <FieldLabel htmlFor="web-access-clear-proxy">
              <Checkbox
                id="web-access-clear-proxy"
                checked={clearProxy}
                disabled={disabled}
                onCheckedChange={(on) => setClearProxy(on === true)}
              />
              清除专用代理
            </FieldLabel>
          </Field>
          <Field>
            <FieldLabel>Agent 使用权限</FieldLabel>
            <FieldDescription>权限统一在「工具授权」中管理，保存此页不会修改 Agent 授权。</FieldDescription>
            <Button variant="outline" className="self-start" onClick={() => openSystemSettings("tool-access")}>
              管理工具授权
            </Button>
            {settings && (
              <FieldDescription role="status">
                {!settings.web_search_enabled
                  ? "总开关已关闭"
                  : !settings.ready
                    ? "默认来源配置不完整"
                    : settings.effective_agent_roles.length
                      ? `当前可调用：${agents
                          .filter(([role]) => settings.effective_agent_roles.includes(role))
                          .map(([, name]) => name)
                          .join("、")}`
                      : "尚无可调用的 Agent，请前往工具授权开启搜索工具"}
              </FieldDescription>
            )}
          </Field>
          <Field>
            <FieldLabel htmlFor="web-access-test-source">测试供应商</FieldLabel>
            <Select
              value={testSource}
              disabled={disabled}
              onValueChange={(value) => {
                setTestSource(value as WebSearchSelection | "all");
                setResult(null);
              }}
            >
              <SelectTrigger id="web-access-test-source" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                <SelectGroup>
                  {["auto", "all", ...sources].map((source) => (
                    <SelectItem key={source} value={source}>
                      {label(source)}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>
          <Field>
            <FieldLabel htmlFor="web-access-query">测试搜索词</FieldLabel>
            <Input
              id="web-access-query"
              value={query}
              disabled={disabled}
              onChange={(event) => setQuery(event.target.value)}
            />
            <FieldDescription>测试使用当前表单值，不会保存配置；供应商可能按其规则收费。</FieldDescription>
          </Field>
          {loadError && <FieldError>{loadError}</FieldError>}
          {result && (
            <FieldDescription role="status">
              {result.ok
                ? `搜索完成：${result.count ?? 0} 条结果，${result.latency_ms ?? 0} ms`
                : `搜索失败：${result.error}`}
            </FieldDescription>
          )}
          {result?.sources?.length ? (
            <FieldDescription>
              实际供应商：{result.sources.map(label).join("、")}；网站范围：{result.domain_filter?.join("、") || "全网"}
            </FieldDescription>
          ) : null}
          {result?.ok && result.warnings?.map((warning) => <FieldError key={warning}>{warning}</FieldError>)}
          {result?.results?.map((item, index) => (
            <Field key={`${item.url}-${index}`}>
              <FieldDescription>
                {label(item.engine)} · {resultHost(item.url)}
              </FieldDescription>
              <a href={item.url} target="_blank" rel="noopener noreferrer" className="text-sm underline">
                {item.title || item.url}
              </a>
              <FieldDescription>{item.snippet || item.summary}</FieldDescription>
            </Field>
          ))}
        </FieldGroup>
      </CardContent>
      <CardFooter className="mt-4 flex flex-wrap gap-2">
        {loadError ? (
          <Button variant="outline" onClick={() => void load()}>
            重新加载
          </Button>
        ) : (
          <>
            <Button
              disabled={disabled || (!!settings?.web_search_enabled && !!invalid)}
              onClick={() => void save(settings!.web_search_enabled)}
            >
              保存搜索配置
            </Button>
            <Button variant="outline" disabled={disabled || testInvalid || !query.trim()} onClick={() => void test()}>
              {busy ? "处理中…" : "测试搜索"}
            </Button>
          </>
        )}
      </CardFooter>
    </Card>
  );
}
