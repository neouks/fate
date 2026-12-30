import {profileTLS,tlsKey} from '../../pi/profile-tls.js';
import {registerAgentToolAccessRoutes} from './agent-tool-access.js';
import { readPreferences } from '../../search/sources.js';
import {executionSettings,EXECUTION_DEFAULTS,resolveShell,pythonInterpreter,runProgram} from '../../config/execution.js';
import {normalizeProbeProxy} from './global-proxy.js';
import {registerWebSearchRoutes} from './web-search.js';
import {registerAgentManagementRoutes} from './agents-management.js';
import {registerGlobalProxyRoutes} from './global-proxy.js';
import {resourceUsageList,emptyResourceUsage} from '../../db/resource-usage.js';
import {skillFilePath,parseSkillDocument,loadBoundSkills} from '../../agent/skill-files.js';
import {profilePolicy,validateProfilePolicy,validateRetryRule,rejectRetiredRetry} from '../../pi/profile-policy.js';
import {configuredRuntimeResources,resourcePolicy,invalidateRuntimeResources,validateRuntimeResources} from '../../engine/runtime-resources.js';
import {catalogTools} from '../../agent/tool-catalog.js';
import {WORKER_TOKEN_LIMIT,workerTokenLimit,WORKER_CACHE_READ_PERCENT,workerCacheReadPercent} from '../../db/worker-token-budget.js';
import {compactionDisabled,roleContextPolicy} from '../../agent/context-policy.js';
import {toolIdentity} from '../../agent/tool-registry.js';
import {runtimeConfiguration} from '../../engine/runtime-config.js';
import {globalWorkerLimit,MAX_GLOBAL_WORKER_LIMIT} from '../../engine/worker-capacity.js';
// 系统配置路由：settings KV / agents（列表+提示词）/ LLM profiles / MCP / skills 文件树。
// web-search、judge、http-auth、pool 等子配置属已删除模块（routes/removed.ts 统一 404）。

import { readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { describeModelError, testProfileConnection, type ProfileLike } from "../../pi/providerFromProfile.js";
import {profileFetch} from '../../pi/profile-fetch.js';
import {literalBaseURL} from '../../pi/literal-base-url.js';
import {rememberWindow,sameRoute,validWindow,type WindowReading} from '../../pi/context-window.js';
import { chooseWindow,detectModelOutputLimit,discoverProfileWindow } from "../../pi/model-output-limit.js";
import type { LLMProfile } from "../../db/platform.js";
import { ActiveLLMProfileDeleteError, LLMProfileNotFoundError } from "../../db/platform.js";
import {validateServerTransport} from '../../pi/mcpTransport.js';

// A draft may preview a server-detected value. Saved profiles only use trusted server readings.
function previewWindow(value:unknown):WindowReading|undefined{
  return validWindow(value)?{tokens:value,source:'metadata'}:undefined;
}

function profileDTO(p: LLMProfile): Record<string, unknown> {
  return {
    id: p.id,
    name: p.name,
    format: p.format,
    base_url: p.baseURL,
    proxy: p.proxy,
    tls: p.tls,
    model: p.model,
    api_key: "", // 列表面不回传 key
    api_key_hint: p.apiKeyHint,
    rate_per_second: p.ratePerSecond,
    rate_per_minute: p.ratePerMinute,
    context_window_k: p.contextWindowK,
    supports_images:p.supportsImages===true,
    thinking_type: p.thinkingType,
    reasoning_effort: p.reasoningEffort,
    is_default: p.isDefault,
    priority: p.priority,
    pool_exclude: p.poolExclude,
    streaming: p.streaming,
    max_tokens: p.maxTokens,
    detected_max_tokens: p.detectedMaxTokens,
    max_tokens_field: p.maxTokensField,
    session_header_key: p.sessionHeaderKey,
    retry: p.retry,
    effective:profilePolicy(p),
    inactive_fields:['retry.empty','retry.stream'],
  };
}

export function registerConfigRoutes(app: FastifyInstance): void {
  registerAgentToolAccessRoutes(app);
  registerGlobalProxyRoutes(app);
  registerWebSearchRoutes(app);
  app.get('/api/tasks/:id/runtime-config',async(req,reply)=>{const id=Number((req.params as {id:string}).id);if(!await app.db.tasks().getTask(id))return reply.code(404).send({error:'task not found'});return runtimeConfiguration(app.db,{taskID:id});});
  app.get('/api/conversations/:id/runtime-config',async(req,reply)=>{const id=Number((req.params as {id:string}).id);if(!(await app.db.query('SELECT id FROM conversations WHERE id=$1',[id])).rowCount)return reply.code(404).send({error:'conversation not found'});return runtimeConfiguration(app.db,{conversationID:id});});
  // ─── LLM 测试连接：按 body 参数（或已存 profile id）构造 provider 做一次最小补全 ───
  // ─── 内置工具目录 ───
  app.get("/api/tools", async () => catalogTools(app.db));

  app.put("/api/tools/:key", async (req, reply) => {
    const p = req.params as { key: string };
    const catalogRow=(await app.db.query('SELECT kind FROM tools WHERE key=$1',[p.key])).rows[0];
    if(!catalogRow)return reply.code(404).send({error:'工具不存在'});
    if(catalogRow&&['retired','unsupported'].includes(toolIdentity(p.key,String(catalogRow.kind)).implementation_status))throw Object.assign(new Error('当前版本不支持此历史工具，不能重新启用'),{statusCode:410});
    const b = (req.body ?? {}) as Record<string, unknown>;
    if(typeof b!=='object'||Array.isArray(b))return reply.code(400).send({error:'请求体必须为对象'});
    if('schema' in b && catalogRow.kind==='builtin')return reply.code(400).send({error:'内置工具参数由代码定义，只读'});
    if('description' in b && typeof b.description!=='string')return reply.code(400).send({error:'description 必须为字符串'});
    if('enabled' in b && typeof b.enabled!=='boolean')return reply.code(400).send({error:'enabled 必须为布尔值'});
    if('agents' in b)return reply.code(400).send({error:'请在资源授权中管理 Agent 绑定'});
    const sets: string[] = [];
    const params: unknown[] = [];
    if (typeof b["description"] === "string") { params.push(b["description"]); sets.push(`description=$${params.length}`); }
    if (typeof b["enabled"] === "boolean") { params.push(b["enabled"]); sets.push(`enabled=$${params.length}`); }
    if (sets.length === 0) return reply.code(400).send({ error: "无可更新字段" });
    params.push(p["key"]);
    const r = await app.db.query(`UPDATE tools SET ${sets.join(", ")} WHERE key=$${params.length}`, params);
    if(!r.rowCount)return reply.code(404).send({error:'工具不存在'});
    return { ok: (r.rowCount ?? 0) === 1 };
  });

  app.post("/api/tools/:key/reset", async (req, reply) => {
    const p = req.params as { key: string };
    const catalogRow=(await app.db.query('SELECT kind FROM tools WHERE key=$1',[p.key])).rows[0];
    if(!catalogRow)return reply.code(404).send({error:'工具不存在'});
    if(catalogRow.kind!=='builtin')return reply.code(400).send({error:'仅内置工具支持恢复默认说明'});
    if(catalogRow&&['retired','unsupported'].includes(toolIdentity(p.key,String(catalogRow.kind)).implementation_status))throw Object.assign(new Error('当前版本不支持此历史工具，不能重新启用'),{statusCode:410});
    const r = await app.db.query(`UPDATE tools SET description='' WHERE key=$1 AND kind='builtin'`, [p["key"]]);
    if(!r.rowCount)return reply.code(404).send({error:'工具不存在'});
    return { ok: (r.rowCount ?? 0) === 1 };
  });

  // POST /api/llm/test — 兼容三族字段名：profile_id / id（已存 profile，直接字段
  // 非空时覆盖对应项——表单里改了 model 就用改后的，Key 留空回落库存 Key）与
  // provider/model/base_url/api_key 直连参数（新建未保存时的探测）。
  app.post("/api/llm/test", async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const profileID = Number(b["profile_id"] ?? b["id"]) || 0;
    let profile: ProfileLike | null = null;
    if (profileID > 0) {
      const saved=await app.db.platform().profileByID(profileID);
      if (saved) {
        const bodyModel = typeof b["model"] === "string" ? b["model"].trim() : "";
        const bodyKey = typeof b["api_key"] === "string" ? b["api_key"].trim() : "";
        const bodyBase = typeof b["base_url"] === "string" ? b["base_url"] : "";
        profile = {
          id: saved.id, name: saved.name,
          model: bodyModel || saved.model,
          baseURL: bodyBase || saved.baseURL,
          tls: profileTLS(b.tls ?? saved.tls,bodyBase || saved.baseURL),
          apiKey: bodyKey || saved.apiKey,
          contextWindowK: Number(b["context_window_k"] ?? saved.contextWindowK ?? 0), maxTokens: Number(b["max_tokens"] ?? saved.maxTokens ?? 0),
          detectedMaxTokens: Number(b["detected_max_tokens"] ?? saved.detectedMaxTokens ?? 0),
          thinkingType: String(b["thinking_type"] ?? saved.thinkingType ?? ""),
          format: String(b["format"] ?? b["provider"] ?? saved.format ?? "openai").trim(),
          reasoningEffort: String(b["reasoning_effort"] ?? saved.reasoningEffort ?? ""),
          proxy: String(b["proxy"] ?? saved.proxy ?? ""),
          streaming: (b["streaming"] ?? saved.streaming) !== false,
          maxTokensField: String(b["max_tokens_field"] ?? saved.maxTokensField ?? ""),
          sessionHeaderKey: String(b["session_header_key"] ?? saved.sessionHeaderKey ?? ""),
          sessionHeaderValue: 'connectivity-probe',
          supportsImages:(b["supports_images"]??saved.supportsImages)===true,
        };
        profile.detectedContextWindow=previewWindow(b.detected_context_window)??(sameRoute(saved,profile)?saved.detectedContextWindow:undefined);
      } else return { ok: false, error: "模型配置不存在，请重新打开配置页面" };
    }
    if (!profile) {
      profile = {
        id: 0, name: String(b["name"] ?? "probe"),detectedContextWindow:previewWindow(b.detected_context_window),
        model: String(b["model"] ?? "").trim(), baseURL: String(b["base_url"] ?? ""), apiKey: String(b["api_key"] ?? "").trim(),
        contextWindowK: Number(b["context_window_k"] ?? 0), maxTokens: Number(b["max_tokens"] ?? 0), detectedMaxTokens: Number(b["detected_max_tokens"] ?? 0),
        thinkingType: String(b["thinking_type"] ?? ""),
        format: String(b["format"] ?? b["provider"] ?? "openai").trim(),
        reasoningEffort: String(b["reasoning_effort"] ?? ""),
        tls: profileTLS(b.tls,String(b.base_url??"")),
        proxy: String(b["proxy"] ?? ""), streaming: b["streaming"] !== false,
        maxTokensField: String(b["max_tokens_field"] ?? ""),
        sessionHeaderKey: String(b["session_header_key"] ?? ""), sessionHeaderValue: 'connectivity-probe', supportsImages:b['supports_images']===true,
      };
    }
    if (!profile.model || !profile.baseURL) {
      return { ok: false, error: "缺少 model 或 base_url" };
    }
    validateProfilePolicy(profile);
    const result = await testProfileConnection(profile,app.db);
    // 前端契约：一个字都不回的配置直接判失败（网络异常在 pi 层可能只产空回复）。
    if (result.ok && (result.reply ?? "") === "") {
      return { ...result, ok: false, error: `模型 ${profile.model} 未返回任何内容（base_url 不可达或配置无效）` };
    }
    return result;
  });

  // POST /api/llm/models — 使用表单实际协议、密钥和代理拉取目录。
  // 目录端点接在用户提供的 Base URL 后；不推断或补写路径。
  // profile_id 可代替 base_url+api_key（编辑已存配置时 Key 框留空）。
  // 失败也回 200 {ok:false, models:[], error}——前端据此渲染空态并 toast。
  app.post("/api/llm/models", async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    let baseURL = typeof b["base_url"] === "string" ? b["base_url"] : "";
    let apiKey = typeof b["api_key"] === "string" ? b["api_key"].trim() : "";
    let format = String(b["format"] ?? b["provider"] ?? "").trim();
    let tls = b.tls;
    let proxy = typeof b["proxy"] === "string" ? b["proxy"].trim() : undefined;
    const profileID = Number(b["profile_id"] ?? b["id"]) || 0;
    if (profileID > 0) {
      const rows = await app.db.query(`SELECT base_url, api_key, format, proxy, tls FROM llm_profiles WHERE id=$1`, [profileID]);
      const r = rows.rows[0] as Record<string, unknown> | undefined;
      if (r) {
        if (baseURL === "") baseURL = String(r["base_url"] ?? "");
        if (apiKey === "") apiKey = String(r["api_key"] ?? "").trim();
        if (format === "") format = String(r["format"] ?? "openai");
        tls ??= r.tls;
        proxy ??= String(r["proxy"] ?? "").trim();
      } else return { ok: false, models: [], error: "模型配置不存在，请重新打开配置页面" };
    }
    format ||= "openai";
    if (!["openai", "anthropic", "openai-responses"].includes(format)) return { ok: false, models: [], error: `不支持的 LLM 协议：${format}` };
    if (baseURL === "") return { ok: false, models: [], error: "缺少 base_url" };
    const transport=literalBaseURL(baseURL);
    const root = transport.sdkURL;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (format === "anthropic") {
      headers["anthropic-version"] = "2023-06-01";
      if (apiKey !== "") headers["x-api-key"] = apiKey;
    } else if (apiKey !== "") headers["Authorization"] = `Bearer ${apiKey}`;
    const attempt = async (url: string): Promise<string[]> => {
      const res = await profileFetch(transport, proxy, undefined, profileTLS(tls,baseURL))(url, { headers, redirect:'error', signal: AbortSignal.timeout(20_000) });
      if (!res.ok) {
        const raw = await res.text();
        let detail = raw;
        try {
          const body = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
          detail = (typeof body.error === "string" ? body.error : body.error?.message) ?? body.message ?? raw;
        } catch { /* Some upstreams return plain text or an HTML error page. */ }
        const err = new Error(`HTTP ${String(res.status)}${detail ? `：${detail}` : ''}`);
        (err as Error & { status?: number }).status = res.status;
        throw err;
      }
      const body = (await res.json()) as {
        data?: Array<{ id?: string; model?: string } | string>;
        models?: Array<{ id?: string; model?: string } | string>;
      };
      const list = body.data ?? body.models ?? [];
      if (!Array.isArray(list)) throw new Error("模型服务返回的目录格式无效：data/models 应为数组");
      const ids = list
        .map((m) => (typeof m === "string" ? m : String(m?.id ?? m?.model ?? "")))
        .filter((id) => id !== "");
      return [...new Set(ids)].sort();
    };
    try {
      let models: string[];
      models = await attempt(`${root}/models`);
      return { ok: true, models };
    } catch (err) {
      return { ok: false, models: [], error: describeModelError(err, apiKey) };
    }
  });

  app.post('/api/llm/model-output-limit', async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const profileID = Number(b.profile_id) || 0;
    const saved = profileID > 0 ? await platform().profileByID(profileID) : null;
    if (profileID > 0 && !saved) return { ok: false, max_tokens: null, error: '模型配置不存在' };
    const baseURL=String(b.base_url??saved?.baseURL??'');
    const proxy=String(b.proxy??saved?.proxy??'').trim();
    const tls=profileTLS(b.tls??saved?.tls,baseURL);
    const useSavedKey=saved&&baseURL===saved.baseURL&&proxy===saved.proxy&&tlsKey(tls)===tlsKey(saved.tls);
    const endpoint={
      model:String(b.model??saved?.model??'').trim(),baseURL,proxy,tls,
      apiKey:String(b.api_key??'').trim()||(useSavedKey?saved.apiKey:''),
      format:String(b.format??saved?.format??'openai').trim(),
    };
    const result=await detectModelOutputLimit(endpoint,b.refresh===true);
    const current=saved&&sameRoute(saved,endpoint)?saved:null;
    let automatic=chooseWindow(endpoint.model,result,current?.detectedContextWindow);
    if(current&&automatic.source==='metadata'&&result.context_window){
      automatic=await rememberWindow(app.db,current,automatic)??automatic;
    }
    return {...result,automatic_window:automatic};
  });

  const platform = () => app.db.platform();

  // ─── settings KV（保留键的最小面）─────────────────────────────────────────

  const readSettings=async () => {
    const [workers, global_worker_limit, activeTask] = await Promise.all([
      platform().workers(),
      globalWorkerLimit(app.db),
      platform().getSetting("active_task"),
    ]);
    return { ...await executionSettings(app.db),workers,global_worker_limit,web_search_backend:(await readPreferences(app.db)).default_source,llm_pool_enabled:await platform().getBool('llm_pool_enabled',false),llm_pool_bind_fallback:await platform().getBool('llm_pool_bind_fallback',false),runtime_resource_policy:await configuredRuntimeResources(app.db),
      llm_record:await platform().getBool('llm_record',true),
      context_compaction_disabled:await compactionDisabled(app.db),
      planner_context_budget_tokens:Number((await platform().getSetting('planner_context_budget_tokens'))??0),
      [WORKER_TOKEN_LIMIT]:await workerTokenLimit(app.db),[WORKER_CACHE_READ_PERCENT]:await workerCacheReadPercent(app.db),
      worker_context_budget_tokens:Number((await platform().getSetting('worker_context_budget_tokens'))??0),
      pi_context_policy:'native',task_concurrency_enabled:(await platform().getSetting("task_concurrency_enabled"))==="true", task_concurrency_limit:Number(await platform().getSetting("task_concurrency_limit"))||5, effective:{context_compaction_disabled:'all agents; next session and before every compaction; manual compaction immediate',[WORKER_TOKEN_LIMIT]:'next worker model request',[WORKER_CACHE_READ_PERCENT]:'next worker model request',traffic_capture:'next proxy request',global_proxy:'next target request',agent_traffic_binding:'next reporter session; revocation immediate',constraints_inject_planner:'next model request',constraints_inject_worker:'next model request',shell_mode:'next session',python_interpreter:'next script call',runtime_resource_policy:'queued and next admission; existing executions are not preempted',workers:"per task; next claim",global_worker_limit:"global; next claim; existing workers continue",role_settings:"next session",task_concurrency:"next admission",planner_context_budget_tokens:'next planner session',worker_context_budget_tokens:'next worker session'}, active_task: activeTask ?? "" };
  };
  app.get("/api/settings",readSettings);
  app.post("/api/settings/python/detect",async()=>({python_interpreter:pythonInterpreter()}));

  const setSettings = async (req: { body?: unknown }, reply: { code(c: number): { send(v: unknown): unknown } }): Promise<unknown> => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    if(!b||typeof b!=='object'||Array.isArray(b))return reply.code(400).send({error:'请求体必须为对象'});
    const known=new Set([WORKER_TOKEN_LIMIT,WORKER_CACHE_READ_PERCENT,...Object.keys(EXECUTION_DEFAULTS),'web_search_backend','llm_pool_enabled','llm_pool_bind_fallback','llm_record','runtime_resource_policy','pi_context_policy','task_concurrency_enabled','task_concurrency_limit','workers','global_worker_limit','active_task','planner_context_budget_tokens','worker_context_budget_tokens','context_compaction_disabled']);
    for(const key of Object.keys(b))if(!known.has(key))return reply.code(400).send({error:`不支持的设置：${key}`});
    for(const [key,value] of Object.entries(EXECUTION_DEFAULTS))if(b[key]!==undefined&&typeof b[key]!==typeof value)return reply.code(400).send({error:`${key} 类型无效`});
    try{
      if(b[WORKER_TOKEN_LIMIT]!==undefined && (!Number.isSafeInteger(b[WORKER_TOKEN_LIMIT]) || Number(b[WORKER_TOKEN_LIMIT])<0))
        throw new Error('Worker 单次执行 token 额度必须为非负安全整数');
      if(b[WORKER_CACHE_READ_PERCENT]!==undefined&&(!Number.isSafeInteger(b[WORKER_CACHE_READ_PERCENT])||Number(b[WORKER_CACHE_READ_PERCENT])<0||Number(b[WORKER_CACHE_READ_PERCENT])>100))
        throw new Error('缓存读取计入比例必须为 0–100 的整数');
      if(b.global_proxy!==undefined)normalizeProbeProxy(b.global_proxy);
      if(b.shell_mode!==undefined)resolveShell(String(b.shell_mode));
      if(typeof b.python_interpreter==='string'&&b.python_interpreter.trim()){
        const python=pythonInterpreter(b.python_interpreter);const probe=await runProgram(python,['-c','import sys; print(sys.version_info.major)'],{cwd:app.dataDir,timeoutMs:5000});
        if(probe.exitCode!==0||probe.output.trim()!=='3')throw new Error('需要可用的 Python 3 解释器');
      }
      for(const key of ['workers','task_concurrency_limit'])if(b[key]!==undefined&&(!Number.isSafeInteger(b[key])||Number(b[key])<1))throw new Error(`${key} 必须为正整数`);
      if(b.global_worker_limit!==undefined&&(!Number.isSafeInteger(b.global_worker_limit)||Number(b.global_worker_limit)<1||Number(b.global_worker_limit)>MAX_GLOBAL_WORKER_LIMIT))
        throw new Error(`全局 Worker 并发上限必须为 1–${MAX_GLOBAL_WORKER_LIMIT} 的整数`);
      if(b.active_task!==undefined&&typeof b.active_task!=='string')throw new Error('active_task 必须为字符串');
      if(b.task_concurrency_enabled!==undefined&&typeof b.task_concurrency_enabled!=='boolean')throw new Error('task_concurrency_enabled 必须为布尔值');
    }catch(error){return reply.code(400).send({error:(error as Error).message});}

    if(b.web_search_backend!==undefined && b.web_search_backend!==(await readPreferences(app.db)).default_source) return reply.code(400).send({error:'请在网络搜索设置中一起保存启用来源和默认来源'});
    const poolKeys=['llm_pool_enabled','llm_pool_bind_fallback'] as const;
    for(const key of [...poolKeys,'llm_record','context_compaction_disabled'])if(b[key]!==undefined&&typeof b[key]!=='boolean')return reply.code(400).send({error:`${key} 必须为布尔值`});
    let resources:ReturnType<typeof resourcePolicy>|undefined;
    if(b.runtime_resource_policy!==undefined){try{resources=resourcePolicy(b.runtime_resource_policy);validateRuntimeResources(app.db,resources);}catch(error){return reply.code(400).send({error:(error as Error).message});}}
    for(const [key,allowed] of Object.entries({pi_context_policy:['native']})){
      if(b[key]!==undefined&&!allowed.includes(String(b[key])))return reply.code(400).send({error:`无效 ${key}`});
    }
    const contextKeys=(['planner','worker'] as const).map(role=>({role,key:`${role}_context_budget_tokens`}));
    for(const {role,key} of contextKeys){
      if(b[key]===undefined)continue;
      if(typeof b[key]!=='number')return reply.code(400).send({error:`${key} 必须为整数`});
      try{roleContextPolicy(role,0,String(b[key]));}catch(error){return reply.code(400).send({error:(error as Error).message});}
    }
    if(b.workers!==undefined){try{await app.db.plannerLockPool(Math.min(128,Number(b.workers)));}catch(error){return reply.code(400).send({error:(error as Error).message});}}
    // Both role settings are validated before either is changed.
    await app.db.transaction(async tx=>{
      if(b.workers!==undefined)await tx.platform().setWorkers(Number(b.workers));
      for(const key of [WORKER_TOKEN_LIMIT,WORKER_CACHE_READ_PERCENT,'pi_context_policy','task_concurrency_enabled','task_concurrency_limit','active_task','global_worker_limit','context_compaction_disabled'])if(b[key]!==undefined)await tx.platform().setSetting(key,String(b[key]));
      for(const key of Object.keys(EXECUTION_DEFAULTS))if(b[key]!==undefined)await tx.platform().setSetting(key,String(b[key]).trim());
      if(b.web_search_backend!==undefined)out.web_search_backend=b.web_search_backend;
      if(b.llm_record!==undefined)await tx.platform().setSetting('llm_record',String(b.llm_record));
      for(const key of poolKeys)if(b[key]!==undefined){await tx.platform().setSetting(key,String(b[key]));out[key]=b[key];out.applies='next_session';}
      if(resources){await tx.platform().setSetting('runtime_resource_policy',JSON.stringify(resources));out.runtime_resource_policy=resources;}
      for(const {key} of contextKeys)if(b[key]!==undefined){
        await tx.platform().setSetting(key,String(b[key]));
        out[key]=b[key];out.applies='next_session';
      }
    });
    if(resources)await invalidateRuntimeResources(app.db);
    return {...await readSettings(),...out};
  };
  app.post("/api/settings", async (req, reply) => setSettings(req, reply));
  app.put("/api/settings", async (req, reply) => setSettings(req, reply));

  registerAgentManagementRoutes(app);

  app.post('/api/llm/preview',async req=>{
    const b=(req.body??{}) as Record<string,unknown>;
    profileTLS(b.tls,String(b.base_url??''));
    const p={detectedContextWindow:previewWindow(b.detected_context_window),model:String(b.model??''),format:String(b.format??'openai'),thinkingType:String(b.thinking_type??''),reasoningEffort:String(b.reasoning_effort??''),
      contextWindowK:Number(b.context_window_k??0),maxTokens:Number(b.max_tokens??0),detectedMaxTokens:Number(b.detected_max_tokens??0),maxTokensField:String(b.max_tokens_field??''),
      ratePerSecond:Number(b.rate_per_second??0),ratePerMinute:Number(b.rate_per_minute??0),sessionHeaderKey:String(b.session_header_key??''),proxy:String(b.proxy??'')};
    validateProfilePolicy(p);
    return {...profilePolicy(p),streaming:b.streaming!==false,supportsImages:b.supports_images===true,
      minRequestIntervalMs:Math.max(p.ratePerSecond>0?1000/p.ratePerSecond:0,p.ratePerMinute>0?60000/p.ratePerMinute:0),
      outputField:p.maxTokensField|| (p.format==='openai-responses'?'max_output_tokens':p.format==='anthropic'||profilePolicy(p).deepseek?'max_tokens':'sdk_auto')};
  });

  // ─── LLM profiles ──────────────────────────────────────────────────────────

  app.get("/api/llm/profiles", async () => {
    const profiles = await platform().listProfiles();
    return { profiles: profiles.map(profileDTO) };
  });

  app.post("/api/llm/profiles", async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const retry = (b["retry"] ?? {}) as Record<string, unknown>;
    const previous=Number(b.id)>0?await platform().profileByID(Number(b.id)):null;
    for(const key of ['empty','stream'] as const)rejectRetiredRetry(retry[key],previous?.retry?.[key],`retry.${key}`);
    const input = {
      id: b["id"] === undefined || b["id"] === null ? undefined : Number(b["id"]),
      name: String(b["name"] ?? ""),
      format: String(b["format"] ?? "openai"),
      baseURL: typeof b["base_url"] === "string" ? b["base_url"] : "",
      tls: profileTLS(b.tls??previous?.tls,String(b.base_url??'')),
      proxy: typeof b["proxy"] === "string" ? b["proxy"] : "",
      model: String(b["model"] ?? ""),
      apiKey: typeof b["api_key"] === "string" ? b["api_key"] : "",
      apiKeyHint: typeof b["api_key_hint"] === "string" ? b["api_key_hint"] : "",
      ratePerSecond: Number(b["rate_per_second"] ?? 0),
      ratePerMinute: Number(b["rate_per_minute"] ?? 0),
      contextWindowK: Number(b["context_window_k"] ?? previous?.contextWindowK ?? 0),
      supportsImages: typeof b["supports_images"]==='boolean'?b["supports_images"]:undefined,
      thinkingType: typeof b["thinking_type"] === "string" ? b["thinking_type"] : "",
      reasoningEffort: typeof b["reasoning_effort"] === "string" ? b["reasoning_effort"] : "",
      priority: Number(b["priority"] ?? 0),
      poolExclude: b["pool_exclude"] === true,
      streaming: b["streaming"] !== false,
      maxTokens: Number(b["max_tokens"] ?? 0),
      detectedMaxTokens: Number(b["detected_max_tokens"] ?? 0),
      maxTokensField: typeof b["max_tokens_field"] === "string" ? b["max_tokens_field"] : "",
      sessionHeaderKey: typeof b["session_header_key"] === "string" ? b["session_header_key"] : "",
      retry: {
        connect: (retry["connect"] ?? {}) as { attempts?: number; interval_ms?: number },
        empty: (previous?.retry?.empty ?? {}) as { attempts?: number; interval_ms?: number },
        stream: (previous?.retry?.stream ?? {}) as { attempts?: number; interval_ms?: number },
      },
    };
    if(!input.name.trim()||!input.model.trim())throw Object.assign(new Error('名称和模型不能为空'),{statusCode:400});
    if(!Number.isSafeInteger(input.priority)||Math.abs(input.priority)>2147483647)throw Object.assign(new Error('候补优先级必须是有效整数'),{statusCode:400});
    validateProfilePolicy(input);
    validateRetryRule(retry.connect);
    const id=await platform().saveProfile(input);
    const saved=await platform().profileByID(id);
    if(saved)await discoverProfileWindow(app.db,saved);
    return { id,effective:profilePolicy(saved??input),inactive_fields:['retry.empty','retry.stream'] };
  });

  app.delete("/api/llm/profiles/:id", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    try {
      await platform().deleteProfile(id);
      return { deleted: 1 };
    } catch (err) {
      if (err instanceof LLMProfileNotFoundError) return reply.code(404).send({ error: "模型配置已不存在" });
      if (err instanceof ActiveLLMProfileDeleteError) return reply.code(409).send({ error: "请先激活其他模型配置" });
      if (err instanceof Error && "code" in err && (err.code === "55P03" || err.code === "40P01")) {
        return reply.code(409).send({ error: "其他操作正在更新模型配置或关联记录，请稍后刷新列表确认删除结果" });
      }
      throw err;
    }
  });

  const activate = async (req: { body?: unknown }, reply: { code(c: number): { send(v: unknown): unknown } }): Promise<unknown> => {
    const id = Number((req.body as { id?: unknown })?.["id"]);
    if (!Number.isInteger(id) || id <= 0) return reply.code(400).send({ error: "bad profile id" });
    try {
      await platform().setActiveProfile(id);
    } catch (err) {
      if (err instanceof LLMProfileNotFoundError) return reply.code(404).send({ error: err.message });
      throw err;
    }
    return { ok: true };
  };
  // 前端契约路径与 M5 规格别名各注册一个。
  app.post("/api/llm/profiles/active", async (req, reply) => activate(req, reply));
  app.post("/api/llm/active", async (req, reply) => activate(req, reply));

  // GET /api/llm — 激活 profile 摘要（引擎 modelResolver 的同一来源）。
  app.get("/api/llm", async () => {
    const p = await platform().activeProfile();
    if (!p) return { configured: false, provider: "", model: "", base_url: "", key_set: false };
    return {
      configured: true,
      provider: p.format,
      model: p.model,
      base_url: p.baseURL,
      proxy: p.proxy,
      key_set: p.apiKey !== "",
      rate_per_second: p.ratePerSecond,
      rate_per_minute: p.ratePerMinute,
      context_window_k: p.contextWindowK,
      effective:profilePolicy(p),
      supports_images:p.supportsImages===true,
      thinking_type: p.thinkingType,
      reasoning_effort: p.reasoningEffort,
    };
  });

  // ─── MCP ───────────────────────────────────────────────────────────────────

  app.get("/api/mcp", async () => {
    const servers = await platform().listMCP();
    const usage = await resourceUsageList(app.db,'mcp');
    return {
      servers: servers.map((m) => ({
        ...emptyResourceUsage,...usage.get(String(m.id)),
        id: m.id,
        name: m.name,
        transport: m.transport,
        command: m.command,
        args: m.args,
        env: m.env,
        url: m.url,
        enabled: m.enabled,
        insecure: m.insecure,
      })),
    };
  });

  app.post("/api/mcp", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    try {
      if(typeof b.name!=='string'||!b.name.trim())throw new Error('MCP name 不能为空');
      validateServerTransport({...b,transport:b.transport??'stdio'});
    } catch(error) { return reply.code(400).send({error:error instanceof Error?error.message:String(error)}); }
    const id = await platform().saveMCP({
      id: b["id"] === undefined || b["id"] === null ? undefined : Number(b["id"]),
      name: String(b["name"] ?? ""),
      transport: String(b["transport"] ?? "stdio"),
      command: typeof b["command"] === "string" ? b["command"] : "",
      args: Array.isArray(b["args"]) ? b["args"] : [],
      env: (b["env"] ?? {}) as Record<string, unknown>,
      url: typeof b["url"] === "string" ? b["url"] : "",
      enabled: b["enabled"] === true,
      insecure: b["insecure"] === true,
    });
    return { id };
  });

  app.delete("/api/mcp/:id", async (req) => {
    const id = Number((req.params as { id: string }).id);
    await platform().deleteMCP(id);
    return { deleted: 1 };
  });

  // ─── skills（文件系统：列表文件树 + SKILL.md 读写）────────────────────────

  app.get("/api/skills", async () => {
    const root = app.skillsRoot;
    const usage = await resourceUsageList(app.db,'skill');
    const skills: Array<Record<string, unknown>> = [];
    let entries: string[] = [];
    try {
      entries = readdirSync(root).filter((n) => {
        try {
          return statSync(skillFilePath(root,n,"",true)).isDirectory();
        } catch {
          return false;
        }
      });
    } catch {
      return { skills: [] };
    }
    for (const name of entries) {
      const dir = path.join(root, name);
      let metadata:Record<string,unknown>={},parseError:string|undefined;
      try {metadata=parseSkillDocument(readFileSync(skillFilePath(root,name,'SKILL.md'),'utf8')).fm;}
      catch(error) {parseError=error instanceof Error?error.message:String(error);}
      const loaded=loadBoundSkills(root,[name]);
      const files = listFiles(dir, dir).map((f) => f.split(path.sep).join("/"));
      skills.push({...emptyResourceUsage,...usage.get(name),name,description:typeof metadata.description==='string'?metadata.description:'',
        license:typeof metadata.license==='string'?metadata.license:undefined,compatibility:typeof metadata.compatibility==='string'?metadata.compatibility:undefined,files,
        loadable:loaded.skills.length>0,model_visible:loaded.skills.some(s=>!s.disableModelInvocation),
        diagnostics:[...(parseError?[parseError]:[]),...loaded.diagnostics.map(d=>d.message)]});
    }
    return { skills };
  });

  // POST /api/skills/file — 读（无 content）或写（有 content）skill 内文本文件。
  app.post("/api/skills/file", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof b["name"] === "string" ? b["name"] : "";
    const file = typeof b["file"] === "string" ? b["file"] : "";
    if (name === "" || file === "" || name.includes("..") || file.includes("..")) {
      return reply.code(400).send({ error: "name/file 不能为空且不允许路径穿越" });
    }
    let target:string;
    try{target=skillFilePath(app.skillsRoot,name,file);}catch(error){return reply.code(400).send({error:error instanceof Error?error.message:String(error)});}
    if (b["content"] === undefined) {
      try {
        return { name, file, content: readFileSync(target, "utf8") };
      } catch {
        return reply.code(404).send({ error: "文件不存在" });
      }
    }
    if (typeof b["content"] !== "string") return reply.code(400).send({ error: "content 必须是字符串" });
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, b["content"]);
    return { ok: true, name, file };
  });
}

/** 递归列出 skill 目录内文件（相对 skill 根；跳过 node_modules/.git，深度<=5）。 */
function listFiles(dir: string, root: string, depth = 0, out: string[] = []): string[] {
  if (depth > 5 || out.length > 500) return out;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === ".git") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(p, root, depth + 1, out);
    else if (e.isFile()) out.push(path.relative(root, p));
  }
  return out;
}
