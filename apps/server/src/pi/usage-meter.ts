import {reportedWindow,rememberWindow} from './context-window.js';
import type {ProfileLike} from './providerFromProfile.js';
import {randomUUID} from 'node:crypto';
import {outputLimitDiagnostic} from './diagnostic.js';
import {assertUsageStorage,saveUsageReceipt,UsageStorageUnavailable} from './usage-outbox.js';
export {configureUsageOutbox,replayUsageOutbox,closeUsageOutbox,usageOutboxMetrics} from './usage-outbox.js';
import {createAssistantMessageEventStream,type Provider,type ProviderResponse,type AssistantMessage,type Model,type SimpleStreamOptions} from '@earendil-works/pi-ai';
import type {Database} from '../db/index.js';
import type {UsageScope} from '../db/usage-ledger.js';
import {createWireDiagnostics, createWireSessionIndex, observeWireRequest} from './wire-diagnostics.js';
import {captureLLMHTTP,LLMRecording,LLM_RECORD_SETTING,redactLLMCredentials,summarizeResponseShape} from './llm-recording.js';
import {flashCostEstimate,isOfficialDeepSeekFlash} from './deepseek-pricing.js';

import {checkWorkerTokenBudget, workerRequestMaxTokens} from '../db/worker-token-budget.js';

const fields=['input','output','cacheRead','cacheWrite'] as const;
type Field=typeof fields[number];
type Counts=Partial<Record<Field,number>>;
const number=(v:unknown):number|undefined=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:undefined;
export class UsageObservation {
 readonly counts:Counts={};seen=false;finalUsage=false;inputTotal:number|undefined;
 private reasoningOutput:number|undefined;
 private cacheConflict=false;
 observe(data:unknown,api:string){
  const d=data as any;
  const u=api==='anthropic-messages'?(d?.message?.usage??d?.usage):(d?.response?.usage??d?.usage??d?.choices?.[0]?.usage);
  if(!u||typeof u!=='object')return;this.seen=true;
  if(api==='anthropic-messages'?!!d?.delta?.stop_reason:api==='openai-completions'?Array.isArray(d?.choices)&&(d.choices.length===0||d.choices.some((c:any)=>!!c.finish_reason)):['response.completed','response.incomplete','response.failed'].includes(d?.type))this.finalUsage=true;
  const put=(key:Field,value:unknown)=>{const n=number(value);if(n!==undefined)this.counts[key]=n;};
  if(api==='anthropic-messages'){
   if(number(u.input_tokens)!==undefined){put('input',u.input_tokens);put('cacheRead',u.cache_read_input_tokens??0);put('cacheWrite',u.cache_creation_input_tokens??0);}
   else{put('cacheRead',u.cache_read_input_tokens);put('cacheWrite',u.cache_creation_input_tokens);}
   put('output',u.output_tokens);if(this.counts.input!==undefined&&this.counts.cacheRead!==undefined&&this.counts.cacheWrite!==undefined)this.inputTotal=this.counts.input+this.counts.cacheRead+this.counts.cacheWrite;
  }else{
   const completions=api==='openai-completions';
   const hits=completions?number(u.prompt_cache_hit_tokens):undefined;
   const misses=completions?number(u.prompt_cache_miss_tokens):undefined;
   const prompt=number(completions?u.prompt_tokens:u.input_tokens)??(hits!==undefined&&misses!==undefined?number(hits+misses):undefined);
   const detailsRead=number(completions?(u.prompt_tokens_details?.cached_tokens??u.cached_tokens):u.input_tokens_details?.cached_tokens);
   const read=detailsRead??hits;
   const write=number((api==='openai-completions'?u.prompt_tokens_details:u.input_tokens_details)?.cache_write_tokens??0);
   if(prompt!==undefined)this.inputTotal=prompt;
   const conflict=(hits!==undefined&&detailsRead!==undefined&&hits!==detailsRead)||
     (prompt!==undefined&&read!==undefined&&((read+(write??0)>prompt)||(misses!==undefined&&read+misses!==prompt)));
   if(conflict){
    this.cacheConflict=true;
    delete this.counts.input;delete this.counts.cacheRead;delete this.counts.cacheWrite;
   }else if(!this.cacheConflict){
    put('cacheRead',read);put('cacheWrite',write);
    if(prompt!==undefined&&read!==undefined&&write!==undefined)put('input',prompt-read-write);
   }
   put('output',completions?u.completion_tokens:u.output_tokens);
   const reasoning=number((completions?u.completion_tokens_details:u.output_tokens_details)?.reasoning_tokens);
   if(reasoning!==undefined)this.reasoningOutput=reasoning;
  }
 }
 result(native:unknown,notSent=false,interrupted=false){
  const n=native as any;const c={...this.counts};
  // Unsupported native adapters may provide real positive normalized usage. A zero SDK placeholder is never proof.
  if(!this.seen&&fields.every(k=>number(n?.[k])!==undefined)&&fields.some(k=>n[k]>0))for(const k of fields)c[k]=n[k];
  const known=fields.filter(k=>c[k]!==undefined);
  const inputTotal=this.inputTotal??(known.length===4?c.input!+c.cacheRead!+c.cacheWrite!:undefined);
  const consistent=inputTotal===undefined||(c.cacheRead??0)+(c.cacheWrite??0)<=inputTotal;
  const quality=known.length===4&&consistent?(interrupted&&!this.finalUsage?'partial':'complete'):notSent&&!known.length?'not_sent':known.length?'partial':'unknown';
  return {input:c.input??0,output:c.output??0,cacheRead:c.cacheRead??0,cacheWrite:c.cacheWrite??0,
   ...(this.reasoningOutput!==undefined&&c.output!==undefined&&this.reasoningOutput<=c.output?{reasoningOutput:this.reasoningOutput}:{}),
   inputTotal:inputTotal??0,totalTokens:(inputTotal??((c.input??0)+(c.cacheRead??0)+(c.cacheWrite??0)))+(c.output??0),_input_total_known:inputTotal!==undefined||notSent,_cache_read_known:(c.cacheRead!==undefined||notSent)&&consistent,_quality:quality,_known_fields:quality==='not_sent'?[...fields]:known,_source:'provider',_receipt_seq:1};
 }
}
// Summary streams bypass the agent's normal message and payload events.
export interface CompactionObserver {
 start():void;
 payload(value:unknown):void|Promise<void>;
 response(message:AssistantMessage,status?:number):void;
}
export type MeterContext=UsageScope&{role:string;purpose:string;observer?:CompactionObserver};
const sessionWire = createWireSessionIndex();
export function meterProvider(db:Database,provider:Provider,profile:ProfileLike,context:()=>MeterContext):Provider {
 const wireByPurpose=new Map<string,ReturnType<typeof createWireDiagnostics>>();
 const secrets=[profile.apiKey?.trim()??'',profile.sessionHeaderValue??''];
 return new Proxy(provider,{get(target,key){
  if(key!=='stream'&&key!=='streamSimple'){
   const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
  }
  return (model:Model<any>,messages:any,options:SimpleStreamOptions={})=>{
   const stream=createAssistantMessageEventStream(),{observer,...scope}=context(),requestID=randomUUID(),observation=new UsageObservation();
   let auditID=0,attempted=false,saved=false,sequence=0;
   // Summaries do not reason and keep their own bounded allowance even when
   // the conversation's automatic reasoning budget is larger.
   let maxTokens=scope.purpose==='compaction'?Math.min(model.maxTokens,options.maxTokens??8192):options.maxTokens;
   let budgetCeiling:number|undefined;
   let requestModel=model;
   let lastMessage:AssistantMessage|undefined;
   let responseStatus:number|undefined;
   let recording:LLMRecording|undefined;
   let wire:ReturnType<ReturnType<typeof createWireDiagnostics>>;
   const reservation=()=>({_context_window:model.contextWindow,...(budgetCeiling===undefined?{}:{_budget_ceiling:budgetCeiling}),...(wire?{_wire:wire}:{})});
   const snapshot=()=>{const value=observation.result(undefined);return {...value,...reservation(),_quality:value._quality==='complete'?'partial':value._quality,_receipt_seq:++sequence};};
   const record=async(message:AssistantMessage)=>{
    if(saved)return;saved=true;lastMessage=message;
    const status=['error','length'].includes(message.stopReason)?'failed':message.stopReason==='aborted'?'aborted':'completed';
    const usage=observation.result(message.usage,!attempted,['error','aborted'].includes(message.stopReason));
    const estimate=usage._quality==='complete'&&isOfficialDeepSeekFlash(model.id,model.baseUrl)&&usage.cacheWrite===0
      ?flashCostEstimate(usage.cacheRead,usage.input,usage.output,usage.reasoningOutput):undefined;
    const durable=await saveUsageReceipt(db,{requestID,auditID,status,finishedAt:new Date().toISOString(),usage:{...usage,...reservation(),
      ...(estimate?{_cost_estimate:estimate}:{}),_response_shape:summarizeResponseShape(message),_stop_reason:message.stopReason,_receipt_seq:++sequence}});
    if(!durable)throw new UsageStorageUnavailable();
    observer?.response(message,responseStatus);
    if(message.stopReason==='error'&&message.errorMessage){
      const tokens=reportedWindow(message.errorMessage);
      if(tokens)await rememberWindow(db,profile,{tokens,source:'provider'}).catch(()=>undefined);
    }
    const detail=message.errorMessage??(message.stopReason==='length'?outputLimitDiagnostic(message):undefined);
    if(detail)await db.query('UPDATE llm_request_attempts SET error=$2 WHERE request_id=$1',[requestID,redactLLMCredentials(detail,secrets).replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi,'$1[redacted]@').replace(/Bearer\s+[^\s]+/gi,'Bearer [redacted]').replace(/sk-[A-Za-z0-9_-]+/g,'[redacted]').slice(0,1000)]).catch(()=>undefined);
    await recording?.save(db,auditID,message,usage).catch(()=>console.warn('[llm-recording] 无法保存录制正文',requestID));
   };
   void(async()=>{
    try{
     observer?.start();
     await assertUsageStorage(db,options.signal);
     const row=await db.transaction(async tx=>{
      if(scope.runtimeID&&!(await tx.query('SELECT id FROM runtime_role_configs WHERE id=$1 AND finished_at IS NULL AND expires_at>clock_timestamp() FOR SHARE',[scope.runtimeID])).rowCount)throw new Error('模型执行器已过期');
      const budget=await checkWorkerTokenBudget(tx,scope);
      if(budget){
       maxTokens=workerRequestMaxTokens(budget,model,maxTokens);
       // Some PI adapters add a thinking allowance to maxTokens. Clamp the
       // model ceiling too, so thinking cannot expand this request's reservation.
       requestModel={...model,maxTokens};
       const ceiling=model.contextWindow+maxTokens;
       if(Number.isSafeInteger(ceiling)&&ceiling>0)budgetCeiling=ceiling;
      }
      const audit=await tx.query(`INSERT INTO llm_request_attempts(request_id,task_id,conversation_id,role,profile_id,model,status,purpose,runtime_id,usage)
       VALUES($1,$2,$3,$4,$5,$6,'running',$7,$8,$9::jsonb) RETURNING id,
       COALESCE((SELECT value IN ('true','1') FROM settings WHERE key=$10),true) AS record_bodies`,[requestID,scope.taskID||null,scope.conversationID??null,scope.role,profile.id>0?profile.id:null,model.id,scope.purpose,scope.runtimeID??null,JSON.stringify(reservation()),LLM_RECORD_SETTING]);
      await tx.query(`UPDATE llm_usage_ledger SET profile_name=$2,intent_id=$3,main_seg=$4,turn_id=$5,scope_key=COALESCE(runtime_id,$5,request_id) WHERE request_id=$1`,
       [requestID,profile.name,scope.intentID??null,scope.mainSegment??null,scope.turnID??null]);return audit;
     });
     auditID=Number(row.rows[0]!.id);
     if(row.rows[0]!.record_bodies===true)recording=new LLMRecording(messages,secrets);
     // Each physical attempt has its own reservation and receipt. Hidden SDK
     // retries must not consume several requests against a single ceiling.
     const inner=(target[key] as any).call(target,requestModel,messages,{...options,maxRetries:0,...(maxTokens===undefined?{}:{maxTokens}),
      ...(recording?{[captureLLMHTTP]:recording}:{}),
      [observeWireRequest]:(payload:unknown)=>{
       if(options.sessionId && (scope.taskID || scope.conversationID)){
        wire=sessionWire([scope.taskID,scope.conversationID,scope.role,scope.intentID,scope.mainSegment,
          scope.purpose,profile.id,model.provider,model.id,model.api,options.sessionId],payload);
        return;
       }
       let measure=wireByPurpose.get(scope.purpose);
       if(!measure){measure=createWireDiagnostics();wireByPurpose.set(scope.purpose,measure);}
       wire=measure(payload);
      },
      onPayload:async(payload:unknown,m:Model<any>)=>{const result=await options.onPayload?.(payload,m);await observer?.payload(result??payload);attempted=true;return result;},
      onResponse:async(r:ProviderResponse,m:Model<any>)=>{
        attempted=true;responseStatus=r.status;await options.onResponse?.(r,m);
      },
      onProviderStreamEvent:async(event:unknown,m:Model<any>)=>{const before=JSON.stringify(observation.counts);observation.observe(event,String(model.api));if(observation.seen&&JSON.stringify(observation.counts)!==before)await saveUsageReceipt(db,{requestID,auditID,status:'running',finishedAt:null,usage:snapshot()});await options.onProviderStreamEvent?.(event,m);}});
     for await(const event of inner){if(event.type==='done'||event.type==='error')await record(event.type==='done'?event.message:event.error);stream.push(event);}
     const message=await inner.result();await record(message);stream.end(message);
    }catch(error){
     const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,content:[],timestamp:Date.now(),stopReason:options.signal?.aborted?'aborted':'error',errorMessage:error instanceof Error?error.message:'模型调用失败',
      usage:lastMessage?.usage??{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}} as AssistantMessage;
     if(auditID)try{await record(message);}catch{message.errorMessage=new UsageStorageUnavailable().message;}
     stream.push({type:'error',reason:message.stopReason as 'error'|'aborted',error:message});
    }
   })();return stream;
  };
 }});
}
