import {sameRoute} from './context-window.js';
import {discoverProfileWindow} from './model-output-limit.js';
import {isCredentialError,nativeRetrySettings} from './retry-policy.js';
import {profilePolicy} from './profile-policy.js';
import {contextLimitReached} from './diagnostic.js';
import {isRetryableAssistantError,type AssistantMessage} from '@earendil-works/pi-ai';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { Database } from '../db/index.js';
import type { LLMProfile } from '../db/platform.js';
import type { ModelResolver } from '../engine/engine.js';
import type { ModelSource } from '../agent/roles.js';
import { buildModelSource } from './providerFromProfile.js';
import {readToolCapability} from './tool-sampling.js';
import {meterProvider,type CompactionObserver} from './usage-meter.js';
import {USAGE_STORAGE_ERROR} from './usage-outbox.js';
import type {UsageScope} from '../db/usage-ledger.js';
import {readWorkerTokenBudget} from '../db/worker-token-budget.js';
import {readSessionPreferences,sessionProfile} from '../db/session-preferences.js';

/** The management DTO and all role sessions use this same precedence and ordered chain. */
export async function resolveModelProfiles(db:Database,taskID:number,role:string,context?:{conversationID?:number;profileID?:number;sessionKey?:string}) {
  const task=taskID?(await db.query(`SELECT t.llm_profile_id,t.active_llm_profile_id,t.llm_chain_revision,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('profile_id',c.profile_id,'status',c.status,
      'position',c.position,'last_error',c.last_error) ORDER BY c.position)
      FROM task_llm_profiles c WHERE c.task_id=t.id),'[]'::jsonb) chain
    FROM tasks t WHERE t.id=$1 AND t.deleted_at IS NULL AND t.archived_at IS NULL`,[taskID])).rows[0]:undefined;
  if(taskID&&!task)throw new Error(`任务 #${taskID} 不存在`);
  const profileID=context?.profileID;
  const chain=task?.chain as Array<{profile_id:number;status:string;position:number;last_error:string|null}>|undefined??[];
  const agent=await db.query(`SELECT llm_profile_id AS id,enabled FROM agents WHERE key=$1`,[role]);
  let ids=chain.filter(r=>r.status==='ready').map(r=>Number(r.profile_id));
  const active=Number(profileID??task?.active_llm_profile_id ?? task?.llm_profile_id ?? 0);
  if(ids.includes(active))ids=[active,...ids.filter(id=>id!==active)];
  let source='task_chain';
  if(profileID){ids=[profileID];source='conversation';}
  if(!chain.length&&!profileID){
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
  return {profiles,chain,revision:Number(task?.llm_chain_revision??0),source,resolution:{profile_id:p?.id,name:p?.name??'',model:p?.model??'',format:p?.format??'',source,
    available:!!p && agent.rows[0]?.enabled!==false,
    ...(!p?{reason:chain.length?'任务模型候补链已耗尽':'未配置可用 LLM'}:agent.rows[0]?.enabled===false?{reason:'角色已禁用'}:{})}};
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
  // A busy summary endpoint affects all sessions using that profile, even
  // when their prompt cache or session-affinity headers differ.
  const summaryCooldowns=new Map<string,{until:number}>();
  const sourceFor=async(profile:LLMProfile,taskID:number,role:string,conversationID?:number)=>{
    const headerSession=conversationID?`conversation:${conversationID}`:`task:${taskID||'platform'}:${role}`;
    const scopedProfile={...profile,sessionHeaderValue:profile.sessionHeaderKey?headerSession:undefined,
      toolConstraints:await readToolCapability(db,profile)};
    const key=createHash('sha256').update(JSON.stringify(scopedProfile)).digest('hex');
    let source=cache.get(key);
    if(!source){if(cache.size>=32)cache.clear();source=build(scopedProfile);cache.set(key,source);source.catch(()=>cache.delete(key));}
    return {source:await source,key};
  };
  return async(taskID,role,context)=>{
    let resolved=await resolveModelProfiles(db,taskID,role,context);
    if(!resolved.resolution.available)throw new Error(resolved.resolution.reason);
    let inspected=resolved.profiles[0]!;
    await discoverProfileWindow(db,inspected);
    const preferenceScope={taskID,conversationID:context?.conversationID,sessionKey:context?.sessionKey??(['planner','goals'].includes(role)?'plan':undefined)};
    const preferences=await readSessionPreferences(db,preferenceScope);
    let profiles=resolved.profiles.map(p=>sessionProfile(p,preferences));
    let prepared=await Promise.all(profiles.map(p=>sourceFor(p,taskID,role,context?.conversationID)));
    let sources=prepared.map(item=>item.source);
    let selectionHash=createHash('sha256').update(JSON.stringify([resolved.revision,resolved.source,prepared.map(item=>item.key)])).digest('hex');
    const windowListeners=new Set<(size:number)=>void>();
    const notifyWindow=()=>{for(const listener of windowListeners)listener(sources[index]!.model.contextWindow);};
    let lastResponse:AssistantMessage|undefined;
    let index=0,lastError='',lastResponseIndex=0,purpose:'conversation'|'compaction'='conversation';
    let runtimeID:string|undefined,scope:UsageScope={};
    let observer:CompactionObserver|undefined;
    let outputRecovery=false;
    const runtime=await ModelRuntime.create({refreshOnCreate:false});
    const registered=new Map<number,string>();
    for(const [i,source] of sources.entries()){
      const provider=source.modelRuntime.getProvider(source.model.provider);if(!provider)throw new Error('模型 provider 未注册');
      runtime.registerNativeProvider(meterProvider(db,provider,profiles[i]!,()=>({...scope,taskID,conversationID:context?.conversationID,role,purpose,runtimeID,observer})));
      registered.set(profiles[i]!.id,prepared[i]!.key);
    }
    // Registration starts a background catalog refresh. A later registration can
    // supersede a full availability pass before it publishes the new auth snapshot.
    await runtime.refresh({providers:sources.map(s=>s.model.provider),allowNetwork:false});
    const refreshSelection=async(signal?:AbortSignal)=>{
      signal?.throwIfAborted();
      const nextResolved=await resolveModelProfiles(db,taskID,role,context);
      if(!nextResolved.resolution.available)throw new Error(nextResolved.resolution.reason);
      // An automatic reading may change the source hash. Keep the selected
      // fallback when the routing configuration itself has not changed.
      const sameSelection=nextResolved.source===resolved.source&&nextResolved.revision===resolved.revision
        &&nextResolved.profiles.length===profiles.length
        &&nextResolved.profiles.every((p,i)=>p.id===profiles[i]!.id&&sameRoute(p,profiles[i]!));
      const nextIndex=sameSelection?index:0;
      const selected=nextResolved.profiles[nextIndex]!;
      if(inspected.id!==selected.id||!sameRoute(inspected,selected)||inspected.contextWindowK!==selected.contextWindowK){
        await discoverProfileWindow(db,selected);
        inspected=selected;
      }
      const nextPreferences=await readSessionPreferences(db,preferenceScope);
      const nextProfiles=nextResolved.profiles.map(p=>sessionProfile(p,nextPreferences));
      const nextPrepared=await Promise.all(nextProfiles.map(p=>sourceFor(p,taskID,role,context?.conversationID)));
      const nextHash=createHash('sha256').update(JSON.stringify([nextResolved.revision,nextResolved.source,nextPrepared.map(item=>item.key)])).digest('hex');
      if(nextHash===selectionHash)return;
      const changedProviders:string[]=[];
      for(const [i,item] of nextPrepared.entries()){
        const profile=nextProfiles[i]!;
        if(registered.get(profile.id)===item.key)continue;
        const provider=item.source.modelRuntime.getProvider(item.source.model.provider);
        if(!provider)throw new Error('模型 provider 未注册');
        runtime.registerNativeProvider(meterProvider(db,provider,profile,()=>({...scope,taskID,conversationID:context?.conversationID,role,purpose,runtimeID,observer})));
        registered.set(profile.id,item.key);
        changedProviders.push(provider.id);
      }
      if(changedProviders.length)await runtime.refresh({providers:changedProviders,allowNetwork:false,signal});
      signal?.throwIfAborted();
      resolved=nextResolved;profiles=nextProfiles;sources=nextPrepared.map(item=>item.source);
      selectionHash=nextHash;index=nextIndex;lastError='';lastResponse=undefined;lastResponseIndex=0;
    };
    const retryRaw=await db.platform().getSetting('llm_retry_policy');
    let retryPolicy:Record<string,{attempts?:number;interval_ms?:number}>={};
    try{retryPolicy=retryRaw?JSON.parse(retryRaw) as typeof retryPolicy:{}}catch{/* invalid saved setting uses sdk defaults */}
    runtime.registerVirtualModel({provider:'fate-router',id:`task-${taskID}-${role}`,name:`任务 ${taskID} / ${role}`,input:sources.every(s=>s.model.input.includes('image'))?['text','image']:['text'],
      contextWindow:sources[0]!.model.contextWindow,maxTokens:Math.min(...sources.map(s=>s.model.maxTokens)),
      route:async request=>{
        request.signal?.throwIfAborted();
        await refreshSelection(request.signal);
        const profile=profiles[index]!,source=sources[index]!;
        await reserveRequest(db,profile,request.signal);
        request.signal?.throwIfAborted();
        // PI checks this same snapshot as soon as the virtual route returns.
        // Reconcile once locally, without replaying a request or substituting a key.
        const provider=source.model.provider;
        if(!runtime.hasConfiguredAuth(provider)){
          const refreshed=await runtime.refresh({providers:[provider],allowNetwork:false,signal:request.signal});
          request.signal?.throwIfAborted();
          if(!runtime.hasConfiguredAuth(provider)){
            const issue=refreshed.errors.has(provider)?'本地凭据刷新失败':'未找到可用凭据';
            throw new Error(`模型配置 #${profile.id} ${issue}，本次请求未发送`);
          }
        }
        // PI's summarizer does not request reasoning. Inheriting the chat
        // profile here can spend the entire summary allowance on hidden
        // thinking and return no summary. Preserve chat settings separately.
        // PI checks the physical model immediately after this route returns.
        notifyWindow();
        return {model:source.model,thinkingLevel:purpose==='compaction'||outputRecovery?'off':source.thinkingLevel??'off'};
      }});
    return {modelRuntime:runtime,model:runtime.getModel('fate-router',`task-${taskID}-${role}`)!,streaming:profiles[0]?.streaming!==false,modelPolicy:{
      redactError(message){return cleanError(message,profiles);},
      isStreaming(){return profiles[index]?.streaming!==false;},
      retrySettings(){return nativeRetrySettings(profiles[index]?.retry?.connect,retryPolicy.connect);},
      summaryTarget(){
        const profile=profiles[index]!;
        const {contextWindow,outputLimit}=profilePolicy(profile);
        const key=JSON.stringify([profile.id,profile.model,profile.baseURL,profile.format]);
        let cooldown=summaryCooldowns.get(key);
        if(!cooldown){
          cooldown={until:0};
          if(summaryCooldowns.size>=256)summaryCooldowns.delete(summaryCooldowns.keys().next().value!);
          summaryCooldowns.set(key,cooldown);
        }
        return {contextWindow,outputLimit,cooldown};
      },
      bindContextWindow(listener){
        listener(sources[index]!.model.contextWindow);
        windowListeners.add(listener);
        return ()=>{windowListeners.delete(listener);};
      },
      setRuntimeID(id){runtimeID=id;},
      setScope(value){scope={...value};},
      setPurpose(value,hooks){purpose=value;observer=hooks;},
      prepareOutputRecovery(){outputRecovery=true;},
      workerTokenBudget:role==='worker'?()=>readWorkerTokenBudget(db,{...scope,taskID,role},
        Math.max(...sources.map(s=>s.model.contextWindow+s.model.maxTokens))):undefined,
      // Each stream persists its own receipt; the process background timer drains history.
      async finish(){},
      async onResponse(message){
        const m=message as AssistantMessage;
        // pi may emit an aborted synthetic message after a host-completed tool turn.
        // It has no provider request and must not affect request retry state.
        if(m.stopReason==='aborted'&&!m.content?.length&&!m.usage?.totalTokens)return;
        if(m.stopReason!=='error'&&m.stopReason!=='aborted')outputRecovery=false;
        const physical=sources.findIndex(s=>s.model.provider===m.provider);
        lastResponseIndex=physical>=0?physical:index;
        lastError=m.stopReason==='error'?cleanError(m.errorMessage??'模型调用失败',profiles):'';
        if(lastError.startsWith(USAGE_STORAGE_ERROR))return;
        lastResponse=m;
      },
      async failover(signal){
        signal?.throwIfAborted();
        if(!lastError||lastError.startsWith(USAGE_STORAGE_ERROR))return false;
        const p=profiles[lastResponseIndex]!;
        // PI has already exhausted its native retry/overflow recovery before
        // the settlement hook reaches here. Only select the next model; never
        // run a second retry loop or append failed output to the next request.
        if(lastResponse&&contextLimitReached(lastResponse,sources[lastResponseIndex]!.model.contextWindow))return false;
        const hard=isCredentialError(lastError);
        const transient=!!lastResponse&&isRetryableAssistantError(lastResponse);
        if(!hard&&!transient)return false;
        const next=Math.max(index,lastResponseIndex+1);
        if(resolved.source==='task_chain'){
          const current=await db.transaction(async tx=>{
            const row=(await tx.query('SELECT llm_chain_revision FROM tasks WHERE id=$1 FOR UPDATE',[taskID])).rows[0];
            if(!row||Number(row.llm_chain_revision)!==resolved.revision)return false;
            await tx.query(`UPDATE task_llm_profiles SET last_error=$3,status=CASE WHEN $4 THEN 'quota_exhausted' ELSE status END,
              exhausted_at=CASE WHEN $4 THEN now() ELSE exhausted_at END WHERE task_id=$1 AND profile_id=$2`,[taskID,p.id,lastError,hard]);
            if(next<sources.length)await tx.query('UPDATE tasks SET active_llm_profile_id=$2 WHERE id=$1',[taskID,profiles[next]!.id]);
            return true;
          });
          if(!current)return true; // A user saved a newer chain; the next route loads it.
        }
        if(next>=sources.length)return false;
        index=next;
        notifyWindow();
        return true;
      },
    }};
  };
}
