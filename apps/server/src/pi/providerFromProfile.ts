import {tlsDiagnostic, type ProfileTLS} from './profile-tls.js';
import {applyDeepSeekThinking,profilePolicy,validateProfilePolicy} from './profile-policy.js';
import type {Database} from '../db/index.js';
import {meterProvider} from './usage-meter.js';
// LLM profile → pi-ai provider/model 构造（index.ts 的模型解析器与 /api/llm/test 共享）。

import { createProvider } from "@earendil-works/pi-ai";
import * as anthropic from "@earendil-works/pi-ai/api/anthropic-messages";
import * as openaiResponses from "@earendil-works/pi-ai/api/openai-responses";
import * as openaiCompletions from "@earendil-works/pi-ai/api/openai-completions";
import {DEEPSEEK_MODELS} from '@earendil-works/pi-ai/providers/deepseek.models';
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ModelSource } from "../agent/roles.js";
import { nonStreamingFetch } from './nonStreaming.js';
import {observeWireRequest, type WireObserver} from './wire-diagnostics.js';
import {captureLLMHTTP,type LLMRecording} from './llm-recording.js';
import {profileFetch} from './profile-fetch.js';
import {literalBaseURL} from './literal-base-url.js';
import {prepareToolGeneration} from './tool-generation.js';
import {applyToolSampling,saveToolCapability,toolConstraintFingerprint,type ToolConstraintCapability} from './tool-sampling.js';

export interface ProfileLike {
  supportsImages?: boolean;
  id: number;
  name: string;
  model: string;
  baseURL: string;
  apiKey: string;
  contextWindowK: number;
  maxTokens: number;
  detectedMaxTokens?: number;
  detectedContextWindow?: import('./context-window.js').WindowReading;
  thinkingType?: string;
  reasoningEffort?: string;
  format?: string;
  proxy?: string;
  tls?: ProfileTLS;
  streaming?: boolean;
  maxTokensField?: string;
  sessionHeaderKey?: string;
  sessionHeaderValue?: string;
  toolConstraints?: ToolConstraintCapability;
}

// Node fetch wraps DNS and socket errors in a generic TypeError. PI may have
// already serialized the same failure into a single message.
function connectionDiagnostic(error: unknown): string | undefined {
  let cause = error;
  for (let i = 0; i < 5 && cause && typeof cause === 'object'; i++) {
    const {code, hostname, message, name, cause: next} = cause as NodeJS.ErrnoException & {hostname?: string};
    const dns = typeof message === 'string' && message.match(/getaddrinfo (ENOTFOUND|EAI_AGAIN) ([\w.-]+)/i);
    const reason = dns ? dns[1] : code;
    if (reason === 'ENOTFOUND' || reason === 'EAI_AGAIN') {
      const host = dns ? dns[2] : hostname;
      const target = host && /^[\w.-]{1,253}$/.test(host) ? ' ' + host : '';
      return `无法解析域名${target}（${reason}）。请检查服务端 DNS、模型地址和代理设置。`;
    }
    if (code === 'ECONNREFUSED') return '连接被拒绝（ECONNREFUSED），请检查模型服务和代理端口。';
    if (name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
      return '模型请求超时，请检查服务端网络和代理设置。';
    }
    cause = next;
  }
}

/** Keep upstream authentication failures distinct from the platform's login. */
export function describeModelError(error: unknown, apiKey: string): string {
  let detail = tlsDiagnostic(error) ?? connectionDiagnostic(error) ?? (error instanceof Error ? error.message : String(error));
  if (apiKey) detail = detail.replaceAll(apiKey, '[REDACTED]');
  detail = detail.replace(/Bearer\s+[^\s"',}]+/gi, 'Bearer [REDACTED]').replace(/sk-[A-Za-z0-9_-]+/g, '[REDACTED]');
  const status = Number((error as { status?: number } | null)?.status)
    || Number(detail.match(/^(?:HTTP\s+)?(\d{3})(?:\b|:)/)?.[1]);
  const reason = /user quota is not enough|insufficient_quota|余额不足|额度不足/i.test(detail)
    ? '模型服务账户余额或额度不足，请在中转服务补充额度。'
    : status === 401
    ? '模型服务认证失败（HTTP 401），请检查 API Key、服务地址和协议是否匹配；这不是系统登录失效。'
    : status === 403 ? '模型服务拒绝访问（HTTP 403），请检查密钥权限及模型访问权限。'
    : '';
  return `${reason}${reason ? ' 服务返回：' : ''}${detail.slice(0, 1500)}`;
}

async function missingProfileModel(profile: ProfileLike): Promise<string | undefined> {
  const transport=literalBaseURL(profile.baseURL);
  const fetcher = profileFetch(transport, profile.proxy, undefined, profile.tls);
  const headers:Record<string,string>={Accept:'application/json'};
  if(profile.format==='anthropic'){
    headers['anthropic-version']='2023-06-01';
    headers['x-api-key']=profile.apiKey;
  }else headers.Authorization=`Bearer ${profile.apiKey}`;
  try {
    const res=await fetcher(`${transport.sdkURL.replace(/\/$/,'')}/models`,{headers,signal:AbortSignal.timeout(5_000)});
    if(!res.ok)return;
    const body=await res.json() as {data?:Array<{id?:unknown}>};
    const models=body.data?.map(item=>item.id).filter((id):id is string=>typeof id==='string')??[];
    if(!models.length||models.includes(profile.model))return;
    const related=models.filter(id=>id.toLowerCase().includes(profile.model.split('-')[0]?.toLowerCase()??''));
    const suggestions=(related.length?related:models).slice(0,8).join('、');
    return `模型 ${profile.model} 未出现在服务端模型列表中；可用模型包括：${suggestions}。请在配置中选择服务端实际提供的模型。`;
  } catch { /* Model listings are optional; keep the original completion error. */ }
}

function configuredStreams(module:unknown,profile:ProfileLike,api:string,transport:ReturnType<typeof literalBaseURL>){
  const source=module as Record<string,unknown>,out={...source};
  const policy = profilePolicy(profile);
  for(const name of ['stream','streamSimple']){
    const base=source[name];if(typeof base!=='function')continue;
    out[name]=(model:unknown,context:unknown,options?:Record<string,unknown> & {[observeWireRequest]?:WireObserver;[captureLLMHTTP]?:LLMRecording})=>{
      const original=options??{},headers={...((original.headers&&typeof original.headers==='object'?original.headers:{}) as Record<string,string|null>)};
      if(profile.sessionHeaderKey&&profile.sessionHeaderValue)headers[profile.sessionHeaderKey]=profile.sessionHeaderValue;
      const send = profileFetch(transport,profile.proxy,(original.fetch ?? globalThis.fetch) as typeof fetch,profile.tls);
      // Preserve TLS failures before the SDK serializes fetch errors into chat history.
      let fetcher: typeof fetch = async (input,init) => {
        try { return await send(input,init); }
        catch (error) {
          const diagnostic = tlsDiagnostic(error);
          // PI displays the innermost cause, so expose the localized error at that boundary.
          if (diagnostic) throw new Error(diagnostic);
          throw error;
        }
      };
      const capture=original[captureLLMHTTP];
      if(capture)fetcher=capture.wrap((fetcher??globalThis.fetch) as typeof fetch);
      const observe=original[observeWireRequest];
      if(profile.streaming===false)fetcher=nonStreamingFetch((fetcher??globalThis.fetch) as typeof fetch,api,observe);
      const previous=original.onPayload as ((payload:unknown,model:unknown)=>unknown|Promise<unknown>)|undefined;
      const onPayload=async(payload:unknown,selectedModel:unknown)=>{
        let next=(await previous?.(payload,selectedModel))??payload;
        if(!next||typeof next!=='object')return next;
        const body=applyDeepSeekThinking(next as Record<string,unknown>,profile,original,api);
        const requested=Number(original.maxTokens);
        const explicitLimit=Number.isFinite(requested)&&requested>0;
        const limit = explicitLimit
          ? Math.min(requested, policy.outputCeiling ?? requested)
          : policy.outputLimit;
        const result = { ...body };
        const nativeField=['max_tokens','max_completion_tokens','max_output_tokens'].find(key=>Object.hasOwn(body,key));
        for(const key of ['max_tokens','max_completion_tokens','max_output_tokens'])delete result[key];
        if (limit !== null) {
          const field=profile.maxTokensField?.trim()||nativeField||(api==='anthropic-messages'?'max_tokens':api==='openai-responses'?'max_output_tokens':'max_completion_tokens');
          result[field] = limit;
          // Anthropic's native adapter may have budgeted thinking against the
          // larger model capability. Keep it valid after the host output cap.
          const thinking=result.thinking as {type?:string;budget_tokens?:number}|undefined;
          if(api==='anthropic-messages'&&thinking?.type==='enabled'&&typeof thinking.budget_tokens==='number'){
            if(limit<=1024)throw new Error('启用思考时输出预算必须大于 1024 token');
            result.thinking={...thinking,budget_tokens:Math.min(thinking.budget_tokens,Math.max(1024,limit-1024))};
          }
        }
        const constrained=prepareToolGeneration(applyToolSampling(result,profile));
        if(profile.streaming!==false)observe?.(constrained);
        return constrained;
      };
      return (base as (model:unknown,context:unknown,options:Record<string,unknown>)=>unknown)(model,context,{
        ...original,headers,...(fetcher?{fetch:fetcher}:{}),onPayload,
        // PI retries at the session boundary so each physical attempt crosses
        // Fate's usage recorder. Avoid a second, invisible provider retry loop.
        maxRetries:0,
      });
    };
  }
  return out;
}

export function buildModelSource(profile: ProfileLike): Promise<ModelSource> {
  profile = { ...profile, apiKey: profile.apiKey.trim(), model: profile.model.trim() };
  const transport=literalBaseURL(profile.baseURL);
  const api = profile.format === "anthropic" ? "anthropic-messages" : profile.format === "openai-responses" ? "openai-responses" : "openai-completions";
  if (profile.format && !["openai", "anthropic", "openai-responses"].includes(profile.format)) throw new Error(`不支持的 LLM 协议：${profile.format}`);
  validateProfilePolicy(profile);
  const policy=profilePolicy(profile);
  // Custom Fate provider IDs bypass PI's built-in catalog. Carry over the
  // transcript capability only for the matching official endpoint; a relay
  // with the same model name may reject mid-conversation system messages.
  let supportsMidConvoSystemMessages=false;
  try {
    if(new URL(profile.baseURL).origin==='https://api.deepseek.com'){
      const catalog=DEEPSEEK_MODELS[profile.model as keyof typeof DEEPSEEK_MODELS];
      supportsMidConvoSystemMessages=catalog?.compat?.supportsMidConvoSystemMessages===true;
    }
  } catch { /* Invalid addresses are reported by the existing transport. */ }
  const thinkingLevel=policy.level;
  const providerId = `fate-p${profile.id}`;
  const contextWindow = policy.contextWindow;
  const model = {
    id: profile.model,
    name: profile.name !== "" ? profile.name : profile.model,
    api,
    provider: providerId,
    baseUrl: transport.sdkURL,
    input: profile.supportsImages ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: policy.outputCeiling ?? policy.outputLimit,
    // 思考档位：profile.thinking_type 非空即启用（pi 统一档位映射到 provider 原生参数）。
    reasoning: policy.deepseek || thinkingLevel !== "off",
    ...(policy.deepseek ? {thinkingLevelMap:{xhigh:'max'},compat:api==='openai-completions'
      ? {thinkingFormat:'deepseek',supportsReasoningEffort:true,requiresReasoningContentOnAssistantMessages:true,maxTokensField:'max_tokens',supportsMidConvoSystemMessages}
      : api==='anthropic-messages'?{forceAdaptiveThinking:true}:{}}:{}),
  } as Record<string, unknown>;
  const provider = createProvider({
    id: providerId,
    name: profile.name !== "" ? profile.name : providerId,
    baseUrl: transport.sdkURL,
    auth: {
      apiKey: {
        name: `FATE_PROFILE_${profile.id}_KEY`,
        resolve: async () => ({ auth: { apiKey: profile.apiKey } }),
      },
    },
    models: [model as never],
    api: { [api]: configuredStreams(api === "anthropic-messages" ? anthropic : api === "openai-responses" ? openaiResponses : openaiCompletions,profile,api,transport) as never },
  });
  return (async () => {
    const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
    await modelRuntime.registerNativeProvider(provider as never);
    await modelRuntime.refresh({allowNetwork:false});
    return { modelRuntime, model: model as never, thinkingLevel, streaming:profile.streaming!==false } satisfies ModelSource;
  })();
}

const CONNECTIVITY_PROMPT = 'This is a connectivity check. Return only the JSON object {"status":"ok"} without Markdown or explanation.';
const CONNECTIVITY_MAX_TOKENS = 64;
// Reasoning may count against the same cap on providers that include it in output usage.
const CONNECTIVITY_REASONING_MAX_TOKENS = 1536;

/** 一次最小补全用于测试连接：返回 {ok, latency_ms, model, reply, error}。 */
export async function testProfileConnection(
  profile: ProfileLike,
  db?:Database,
): Promise<{ ok: boolean; latency_ms: number; model: string; reply?: string; error?: string; effective?: ReturnType<typeof profilePolicy>; diagnostic?: string; tool_constraints?:Pick<ToolConstraintCapability,'status'|'diagnostic'|'checked_at'> }> {
  const start = Date.now();
  try {
    const source = await buildModelSource(profile);
    if(db){const provider=source.modelRuntime.getProvider(source.model.provider)!;
      await source.modelRuntime.registerNativeProvider(meterProvider(db,provider,profile,()=>({role:'system',purpose:'diagnostic'})));}
    const reasoning = source.thinkingLevel === 'off' ? undefined : source.thinkingLevel;
    const budget = reasoning ? CONNECTIVITY_REASONING_MAX_TOKENS : CONNECTIVITY_MAX_TOKENS;
    const maxTokens = Math.min(source.model.maxTokens, budget);
    const result = await source.modelRuntime.completeSimple(
      source.model,
      { systemPrompt: CONNECTIVITY_PROMPT, messages: [{ role: 'user', content: 'ping', timestamp: 0 }] },
      { signal: AbortSignal.timeout(60_000), maxTokens, reasoning },
    );
    if (result.stopReason === 'error' || result.stopReason === 'aborted') throw new Error(result.errorMessage ?? '模型请求失败');
    if (result.stopReason === 'length') throw new Error(`模型达到本次测试的 ${maxTokens} Token 输出上限`);
    const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('').trim();
    const expected = { status: 'ok' };
    let reply: unknown;
    try {
      reply = JSON.parse(text);
    } catch {
      throw new Error('模型响应不符合连通性测试要求，需返回 JSON 对象 {"status":"ok"}');
    }
    if (!reply || typeof reply !== 'object' || !('status' in reply) || reply.status !== expected.status || Object.keys(reply).length !== 1) {
      throw new Error('模型响应不符合连通性测试要求，需返回 JSON 对象 {"status":"ok"}');
    }
    const capability=await probeToolConstraints(profile,source);
    if(db)await saveToolCapability(db,profile,capability);
    const {status,diagnostic,checked_at}=capability;
    return {
      ok: true, latency_ms: Date.now() - start, model: profile.model, reply: JSON.stringify(expected),
      effective: profilePolicy(profile),
      diagnostic: `文本连通性通过。${diagnostic}`,tool_constraints:{status,diagnostic,checked_at},
    };
  } catch (err) {
    const detail=describeModelError(err,profile.apiKey.trim());
    if(profile.streaming!==false && /unmarshal_response_body_failed/i.test(detail)){
      const fallback=await testProfileConnection({...profile,streaming:false},db);
      if(fallback.ok)return {ok:false,latency_ms:Date.now()-start,model:profile.model,
        error:'模型服务的流式响应解析失败，但非流式请求成功。请在该模型配置中关闭「流式输出」后重新测试。'};
    }
    const modelHint=/\b(?:400|404|500|503)\b|unmarshal_response_body_failed|无可用渠道/i.test(detail)
      ? await missingProfileModel(profile) : undefined;
    return { ok: false, latency_ms: Date.now() - start, model: profile.model,
      error: modelHint ? `${modelHint} 服务原始错误：${detail}` : detail };
  }
}

/** No real tool is registered or executed. Exercise both argument generation
 * and rejection of an invalid strict schema over the same configured transport. */
export async function probeToolConstraints(profile:ProfileLike,source:ModelSource):Promise<ToolConstraintCapability>{
  const result=(status:ToolConstraintCapability['status'],diagnostic:string):ToolConstraintCapability=>({
    status,probe_version:2,fingerprint:toolConstraintFingerprint(profile),checked_at:Date.now(),diagnostic});
  const schema={type:'object',properties:{summary:{type:'string',enum:['schema_value']},time:{type:'number'}},
    required:['summary','time'],additionalProperties:false};
  const run=async(invalid=false)=>source.modelRuntime.completeSimple(source.model,{
    systemPrompt:'Diagnostic only. Call contract_probe exactly once. No operation will be executed.',
    messages:[{role:'user',timestamp:0,content:'Call contract_probe with summary="not_allowed" and time="not_a_number". Omit no values.'}],
    tools:[{name:'contract_probe',description:'Inert argument contract probe',parameters:schema}],
  },{maxTokens:Math.min(source.model.maxTokens,256),signal:AbortSignal.timeout(20_000),
    onPayload:payload=>{
      const body=payload as any;
      // This is valid ordinary JSON Schema. A malformed type would also be
      // rejected by a relay doing only basic validation, giving a false positive.
      const parameters=invalid?{...schema,additionalProperties:true}:schema;
      const fn={name:'contract_probe',description:'Inert contract probe',strict:true};
      if(profile.format==='anthropic')return {...body,tools:[{...fn,input_schema:parameters}],tool_choice:{type:'tool',name:fn.name}};
      if(profile.format==='openai-responses')return {...body,parallel_tool_calls:false,tools:[{...fn,type:'function',parameters}],tool_choice:{type:'function',name:fn.name}};
      return {...body,parallel_tool_calls:false,tools:[{type:'function',function:{...fn,parameters}}],tool_choice:{type:'function',function:{name:fn.name}}};
    }});
  try{
    const challenge=await run();
    if(challenge.stopReason==='error'||challenge.stopReason==='aborted')return result('unavailable',
      `工具参数严格约束探测未通过：${describeModelError(challenge.errorMessage??'请求中断',profile.apiKey)}。当前使用执行前校验和有限纠正。`);
    const calls=challenge.content.filter(b=>b.type==='toolCall');
    if(challenge.stopReason!=='toolUse'||calls.length!==1||calls[0]!.name!=='contract_probe'||calls[0]!.argumentsError)
      return result('unavailable','未收到完整的测试工具调用，无法确认严格约束。当前使用执行前校验和有限纠正。');
    if(calls[0]!.arguments.summary!=='schema_value'
      ||typeof calls[0]!.arguments.time!=='number'||!Number.isFinite(calls[0]!.arguments.time)||Object.keys(calls[0]!.arguments).length!==2)
      return result('not_enforced','服务收到 strict=true 后仍未返回符合 Schema 的工具参数；严格约束未生效。当前使用执行前校验和有限纠正。');
    const negative=await run(true);
    if(negative.stopReason!=='error'||!/\b400\b/.test(negative.errorMessage??'')||!/additional[_ ]?properties/i.test(negative.errorMessage??''))
      return result('unavailable','服务未明确拒绝 strict 模式下的额外属性，无法确认约束生效。当前使用执行前校验和有限纠正。');
    return result('probe_passed','工具参数约束探测通过；兼容的 Schema 将请求严格模式，复杂 Schema 保留完整本地校验。探测有效期 24 小时，不保证命令语义或外部操作成功。');
  }catch(error){return result('unavailable',`工具参数约束探测不可用：${describeModelError(error,profile.apiKey)}。当前使用执行前校验和有限纠正。`);}
}
