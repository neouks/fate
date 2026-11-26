import {classifyModelError,retryRule} from './retry-policy.js';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { Database } from '../db/index.js';
import type { LLMProfile } from '../db/platform.js';
import type { ModelResolver } from '../engine/engine.js';
import type { ModelSource } from '../agent/roles.js';
import { buildModelSource } from './providerFromProfile.js';
import {meterProvider} from './usage-meter.js';
import {USAGE_STORAGE_ERROR} from './usage-outbox.js';
import type {UsageScope} from '../db/usage-ledger.js';
import {readWorkerTokenBudget} from '../db/worker-token-budget.js';
import {readSessionPreferences,sessionProfile} from '../db/session-preferences.js';
import {isOfficialDeepSeekFlash} from './deepseek-pricing.js';

/** The management DTO and all role sessions use this same precedence and ordered chain. */
export async function resolveModelProfiles(db:Database,taskID:number,role:string,context?:{conversationID?:number;profileID?:number;sessionKey?:string}) {
  const task=await db.tasks().getTask(taskID);
  if(taskID&&!task)throw new Error(`任务 #${taskID} 不存在`);
  const sessionKey=context?.sessionKey??(role==='planner'?'plan':undefined);
  const selected=taskID&&sessionKey&&!context?.conversationID
    ?(await db.query('SELECT profile_id FROM task_session_profiles WHERE task_id=$1 AND session_key=$2',[taskID,sessionKey])).rows[0]
    :undefined;
  const profileID=context?.profileID??(selected?Number(selected.profile_id):undefined);
  const chain=await db.query(`SELECT profile_id,status,position,last_error FROM task_llm_profiles WHERE task_id=$1 ORDER BY position`,[taskID]);
  const agent=await db.query(`SELECT llm_profile_id AS id,enabled FROM agents WHERE key=$1`,[role]);
  let ids=chain.rows.filter(r=>r.status==='ready').map(r=>Number(r.profile_id));
  const active=Number(profileID??task?.active_llm_profile_id ?? task?.llm_profile_id ?? 0);
  if(ids.includes(active))ids=[active,...ids.filter(id=>id!==active)];
  let source='task_chain';
  if(profileID){ids=[profileID];source=selected?'task_session':'conversation';}
  if(!chain.rows.length&&!profileID){
    const bound=Number(task?.active_llm_profile_id??task?.llm_profile_id??agent.rows[0]?.id??0);
    const primary=bound||Number((await db.platform().activeProfile())?.id??0);
    source=task?.active_llm_profile_id||task?.llm_profile_id?'task_chain':Number(agent.rows[0]?.id)?'agent_binding':'global_profile';
    if(primary)ids=[primary];
    const poolEnabled=await db.platform().getBool('llm_pool_enabled',false);
    const bindFallback=await db.platform().getBool('llm_pool_bind_fallback',false);
    const explicitlyBound=!!bound;
    if(poolEnabled&&(!explicitlyBound||bindFallback)&&primary){
      const all=await db.platform().listProfiles();
      const candidates=all.filter(p=>p.id===primary||!p.poolExclude).sort((a,b)=>Number(b.id===primary)-Number(a.id===primary)||Number(!!b.isDefault)-Number(!!a.isDefault)||b.priority-a.priority||a.id-b.id);
      ids=candidates.map(p=>p.id);
    }
  }
  const profiles:LLMProfile[]=[];
  for(const id of ids){ const p=await db.platform().profileByID(id);if(p)profiles.push(p); }
  const p=profiles[0];
  return {profiles,chain:chain.rows,source,resolution:{profile_id:p?.id,name:p?.name??'',model:p?.model??'',format:p?.format??'',source,
    available:!!p && agent.rows[0]?.enabled!==false,
    ...(!p?{reason:chain.rows.length?'任务模型候补链已耗尽':'未配置可用 LLM'}:agent.rows[0]?.enabled===false?{reason:'角色已禁用'}:{})}};
}

function cleanError(error:string,profiles:LLMProfile[]){
  for(const p of profiles)if(p.apiKey)error=error.split(p.apiKey).join('[redacted]');
  return error.replace(/(?:Bearer\s+|\bsk-)[\w.-]+/gi,'[redacted]').slice(0,2000);
}

/** Shared database limiter: reservations are serialized per profile across tasks and processes. */
export async function reserveRequest(db:Database,p:LLMProfile,signal?:AbortSignal){
  signal?.throwIfAborted();
  const spacing=Math.max(p.ratePerSecond>0?1000/p.ratePerSecond:0,p.ratePerMinute>0?60000/p.ratePerMinute:0);
  if(!spacing)return;
  const wait=await db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock($1)',[4_000_000_000+p.id]);
    const r=await tx.query(`INSERT INTO llm_request_limits(profile_id,next_at) VALUES($1,clock_timestamp()) ON CONFLICT(profile_id) DO UPDATE SET next_at=GREATEST(llm_request_limits.next_at,clock_timestamp()) RETURNING EXTRACT(EPOCH FROM (next_at-clock_timestamp()))*1000 AS wait`,[p.id]);
    await tx.query(`UPDATE llm_request_limits SET next_at=next_at+($2 * interval '1 millisecond') WHERE profile_id=$1`,[p.id,spacing]);
    return Math.max(0,Number(r.rows[0]?.wait??0));
  });
  if(wait)await delay(wait,undefined,{signal});
  signal?.throwIfAborted();
}

export function makeModelResolver(db:Database,build=buildModelSource):ModelResolver {
  const cache=new Map<string,Promise<ModelSource>>();
  return async(taskID,role,context)=>{
    const resolved=await resolveModelProfiles(db,taskID,role,context);
    if(!resolved.resolution.available)throw new Error(resolved.resolution.reason);
    const preferences=await readSessionPreferences(db,{taskID,conversationID:context?.conversationID,sessionKey:context?.sessionKey??(['planner','goals'].includes(role)?'plan':undefined)});
    const profiles=resolved.profiles.map(p=>sessionProfile(p,preferences)), sources:ModelSource[]=[];
    for(const profile of profiles){
      const headerSession=context?.conversationID?`conversation:${context.conversationID}`:`task:${taskID||'platform'}:${role}`;
      const scopedProfile={...profile,sessionHeaderValue:profile.sessionHeaderKey?headerSession:undefined};
      const key=createHash('sha256').update(JSON.stringify(scopedProfile)).digest('hex');
      let source=cache.get(key);
      if(!source){if(cache.size>=32)cache.clear();source=build(scopedProfile);cache.set(key,source);source.catch(()=>cache.delete(key));}
      sources.push(await source);
    }
    let index=0,retries=0,lastError='',lastResponseIndex=0,purpose:'conversation'|'compaction'='conversation';
    let runtimeID:string|undefined,scope:UsageScope={};
    const runtime=await ModelRuntime.create({refreshOnCreate:false});
    for(const [i,source] of sources.entries()){
      const provider=source.modelRuntime.getProvider(source.model.provider);if(!provider)throw new Error('模型 provider 未注册');
      await runtime.registerNativeProvider(meterProvider(db,provider,profiles[i]!,()=>({...scope,taskID,conversationID:context?.conversationID,role,purpose,runtimeID})));
    }
    await runtime.refresh({allowNetwork:false});
    const retryRaw=await db.platform().getSetting('llm_retry_policy');
    let retryPolicy:Record<string,{attempts?:number;interval_ms?:number}>={};
    try{retryPolicy=retryRaw?JSON.parse(retryRaw) as typeof retryPolicy:{}}catch{/* invalid saved setting uses sdk defaults */}
    runtime.registerVirtualModel({provider:'series-router',id:`task-${taskID}-${role}`,name:`任务 ${taskID} / ${role}`,input:sources.every(s=>s.model.input.includes('image'))?['text','image']:['text'],
      contextWindow:Math.min(...sources.map(s=>s.model.contextWindow)),maxTokens:Math.min(...sources.map(s=>s.model.maxTokens)),
      route:async request=>{
        request.signal?.throwIfAborted();
        await reserveRequest(db,profiles[index]!,request.signal);
        request.signal?.throwIfAborted();
        const source=sources[index]!;
        // PI's summarizer does not request reasoning. Inheriting the chat
        // profile here can spend the entire summary allowance on hidden
        // thinking and return no summary. Preserve chat settings separately.
        return {model:source.model,thinkingLevel:purpose==='compaction'?'off':source.thinkingLevel??'off'};
      }});
    return {modelRuntime:runtime,model:runtime.getModel('series-router',`task-${taskID}-${role}`)!,streaming:profiles[0]?.streaming!==false,modelPolicy:{
      isStreaming(){return profiles[index]?.streaming!==false;},
      cacheEconomyModel(){
        const profile=profiles[index]!, model=sources[index]!.model;
        return isOfficialDeepSeekFlash(profile.model,profile.baseURL)?{id:model.id,provider:model.provider}:undefined;
      },
      setRuntimeID(id){runtimeID=id;},
      setScope(value){scope={...value};},
      setPurpose(value){purpose=value;},
      workerTokenBudget:role==='worker'?()=>readWorkerTokenBudget(db,{...scope,taskID,role},
        Math.max(...sources.map(s=>s.model.contextWindow+s.model.maxTokens))):undefined,
      // Each stream persists its own receipt; the process background timer drains history.
      async finish(){},
      async onResponse(message){
        const m=message as {provider?:string;stopReason?:string;errorMessage?:string;content?:unknown[];usage?:{totalTokens?:number}};
        // pi may emit an aborted synthetic message after a host-completed tool turn.
        // It has no provider request and must not affect request retry state.
        if(m.stopReason==='aborted'&&!m.content?.length&&!m.usage?.totalTokens)return;
        const physical=sources.findIndex(s=>s.model.provider===m.provider);
        lastResponseIndex=physical>=0?physical:index;
        lastError=m.stopReason==='error'?cleanError(m.errorMessage??'模型调用失败',profiles):'';
        if(lastError.startsWith(USAGE_STORAGE_ERROR))return;
        if(!lastError)retries=0;
      },
      async retry(signal){
        signal?.throwIfAborted();
        if(!lastError||lastError.startsWith(USAGE_STORAGE_ERROR))return false;
        const p=profiles[lastResponseIndex]!;
        const classification=classifyModelError(lastError);
        const hard=classification.credential;
        const rule=retryRule(p.retry?.connect,retryPolicy.connect);
        if(classification.transient && retries<rule.attempts){
          retries++;await delay(rule.delay(retries),undefined,{signal});return true;
        }
        // Invalid payloads cannot be fixed by replaying or selecting another
        // provider. Keep the original error.
        if(!hard&&!classification.transient)return false;
        if(resolved.source==='task_chain')await db.query(`UPDATE task_llm_profiles SET last_error=$3,status=CASE WHEN $4 THEN 'quota_exhausted' ELSE status END,exhausted_at=CASE WHEN $4 THEN now() ELSE exhausted_at END WHERE task_id=$1 AND profile_id=$2`,[taskID,p.id,lastError,hard]);
        const next=Math.max(index,lastResponseIndex+1);
        if(next>=sources.length)return false;
        index=next;retries=0;
        if(resolved.source==='task_chain')await db.query('UPDATE tasks SET active_llm_profile_id=$2 WHERE id=$1',[taskID,profiles[index]!.id]);
        return true;
      },
    }};
  };
}
