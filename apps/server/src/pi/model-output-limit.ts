import {tlsKey,tlsDiagnostic,type ProfileTLS} from './profile-tls.js';
import {createHash} from 'node:crypto';
import type {Database} from '../db/index.js';
import type {LLMProfile} from '../db/platform.js';
import {automaticWindow,rememberWindow,validWindow,type WindowReading} from './context-window.js';
import { describeModelError } from './providerFromProfile.js';
import {profileFetch} from './profile-fetch.js';
import {literalBaseURL} from './literal-base-url.js';

type ModelMetadata = Record<string, unknown>;

function record(value: unknown): ModelMetadata | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ModelMetadata : null;
}

export function modelOutputLimit(value: unknown): { maxTokens: number; source: string } | null {
  const model = record(value);
  if (!model) return null;
  const provider = record(model.top_provider);
  for (const [source, candidate] of [
    ['max_output_tokens', model.max_output_tokens],
    ['max_completion_tokens', model.max_completion_tokens],
    ['max_tokens', model.max_tokens],
    ['output_token_limit', model.output_token_limit],
    ['top_provider.max_completion_tokens', provider?.max_completion_tokens],
  ] as const) {
    if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0 && candidate <= 1_000_000) {
      return { maxTokens: candidate, source };
    }
  }
  return null;
}

// Completion budgets and input-only limits do not describe total context.
export function modelContextWindow(value:unknown):number|undefined{
  const item=record(value);
  if(!item)return;
  const fields=['context_length','context_window','context_window_size','max_context_length','max_context_tokens','max_model_len','contextWindow'];
  for(const owner of [record(item.top_provider),item,record(item.limits)]){
    for(const field of fields){
      const raw=owner?.[field];
      const tokens=typeof raw==='string'&&/^\d+$/.test(raw)?Number(raw):raw;
      if(validWindow(tokens))return tokens;
    }
  }
}

type Endpoint={model:string;baseURL:string;apiKey:string;format:string;proxy?:string;tls?:ProfileTLS};
type Limits={ok:boolean;max_tokens:number|null;source?:string;context_window?:number;error?:string};
const cache=new Map<string,{until:number;result:Promise<Limits>}>();

/** Share one bounded lookup across the editor, save and concurrent session starts. */
export function detectModelOutputLimit(input:Endpoint,refresh=false):Promise<Limits>{
  const key=createHash('sha256').update(JSON.stringify([input.model.trim(),input.baseURL,input.format,input.proxy??'',tlsKey(input.tls),input.apiKey])).digest('hex');
  const entry=cache.get(key);
  if(!refresh&&entry&&entry.until>Date.now())return entry.result;
  const result=fetchLimits(input).catch(error=>({ok:false,max_tokens:null,error:describeModelError(error,input.apiKey)}));
  if(cache.size>=128)cache.delete(cache.keys().next().value!);
  const next={until:Date.now()+300_000,result};
  cache.set(key,next);
  void result.then(r=>{if(!r.ok)next.until=Date.now()+30_000;});
  return result;
}

async function fetchLimits(input:Endpoint):Promise<Limits>{
  const {apiKey,format,proxy}=input;
  const model=input.model.trim();
  if(!model||!input.baseURL.trim())return {ok:false,max_tokens:null,error:'缺少 model 或 base_url'};
  if(!['openai','openai-responses','anthropic'].includes(format))return {ok:false,max_tokens:null,error:'不支持的 LLM 协议'};
  const transport=literalBaseURL(input.baseURL);
  const headers:Record<string,string>={Accept:'application/json'};
  if(format==='anthropic'){
    headers['anthropic-version']='2023-06-01';
    if(apiKey)headers['x-api-key']=apiKey;
  }else if(apiKey)headers.Authorization='Bearer '+apiKey;
  const fetcher = profileFetch(transport, proxy, undefined, input.tls);
  const signal=AbortSignal.timeout(4000);
  const limits:Limits={ok:false,max_tokens:null};
  const matches=(entry:unknown)=>{const m=record(entry);return (m?.id??m?.model)===model;};
  let failure:unknown;
  for(const detail of [true,false]){
    const url=transport.sdkURL+'/models'+(detail?'/'+encodeURIComponent(model):'');
    try{
      const response=await fetcher(url,{headers,signal,redirect:'error'});
      if(!response.ok){
        await response.body?.cancel();
        failure=Object.assign(new Error('HTTP '+response.status),{status:response.status});
        if([401,403,429].includes(response.status))break;
        continue;
      }
      const body=record(await response.json());
      const list=body?.data??body?.models;
      const item=detail?(matches(body)?body:record(body?.data)):Array.isArray(list)?list.find(matches):undefined;
      if(!matches(item))continue;
      limits.ok=true;
      const output=modelOutputLimit(item);
      if(output&&!limits.max_tokens){
        limits.max_tokens=output.maxTokens;
        limits.source=(detail?'模型详情 · ':'模型目录 · ')+output.source;
      }
      limits.context_window??=modelContextWindow(item);
      if(limits.max_tokens&&limits.context_window)break;
    }catch(error){failure=error;if(signal.aborted||tlsDiagnostic(error))break;}
  }
  if(!limits.ok)limits.error=failure?describeModelError(failure,apiKey):'服务未返回匹配的模型元数据';
  return limits;
}

export function chooseWindow(model:string,limits:Limits,saved?:WindowReading){
  const tokens=limits.context_window;
  return automaticWindow(model,saved?.source==='provider'||!tokens?saved:{tokens,source:'metadata'});
}

/** Old profiles also get detection without editing. A failed lookup never prevents a model request. */
export async function discoverProfileWindow(db:Database,profile:LLMProfile){
  if(profile.contextWindowK>0||profile.detectedContextWindow||!profile.baseURL)return;
  const {context_window:tokens}=await detectModelOutputLimit(profile);
  if(!tokens)return;
  const saved=await rememberWindow(db,profile,{tokens,source:'metadata'}).catch(()=>undefined);
  if(saved)profile.detectedContextWindow=saved;
}
