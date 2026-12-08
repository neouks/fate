import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {compact,estimateTokens,type ExtensionFactory,type SessionEntry} from '@earendil-works/pi-coding-agent';
import type {AgentRunnerOptions} from './runner.js';
import {TOKEN_LIMIT_REACHED,TOKEN_USAGE_UNCERTAIN} from '../db/worker-token-budget.js';
import {USAGE_STORAGE_ERROR} from './usage-outbox.js';
import {requestSize} from '../agent/prompt-diagnostics.js';
import {projectRecallHistory} from './recall-history.js';
import {flashPeakCost} from './deepseek-pricing.js';
import {compactBoundarySnapshots} from './boundary-snapshot.js';
import {evidenceCheckpoint,attachEvidenceCheckpoint,type EvidenceCheckpoint} from './evidence-checkpoint.js';
import {EVIDENCE_SUMMARY_RULE} from '../evidence/fact-integrity.js';

export interface CompactionHealth {error?:Error; requests:number; completed:number; failed:number; cancelled?:number;deferred?:number;cacheDeferred?:number;timedOut?:number;lastOutputLimit?:number;}
const DEFERRED_COMPACTION='fate_compaction_deferred_v1';
const DEFER_INTERVAL_MS=120_000;
const REQUEST_TIMEOUT_MS=120_000;
const COMPACTION_TIMEOUT_MS=360_000;
const CACHE_RECOVERY_TURNS=2;
type DeferredCompaction={model:string;provider:string;tokens:number;retryAt:number;outputLimit?:number};

class CompactionLengthError extends Error {
  constructor(limit:number){super(`摘要未完整生成（达到 ${limit} token 输出上限），原始会话已保留`);}
}
class CompactionTimeoutError extends Error {
  constructor(message:string){super(message);}
}

export function reuseWarmContext(opts:AgentRunnerOptions, entries:readonly SessionEntry[], tokens:number, window:number, remaining:number):boolean {
  const policy=opts.contextPolicy, route=opts.modelPolicy?.cacheEconomyModel?.();
  if(!route||policy?.mode!=='working_set'||policy.budgetSource!=='automatic')return false;
  // Only a bounded extension of the working set. Explicit budgets, manual
  // checkpoints and overflow recovery remain under the SDK's original policy.
  if(!Number.isFinite(tokens)||!Number.isFinite(window)||tokens<=0||remaining<=0||Number.isNaN(remaining)||
      tokens>=Math.min(policy.thresholdTokens*3,Math.floor(window/2)))return false;
  let completed=0;
  for(let i=entries.length-1;i>=0;i--){
    const entry=entries[i]!;
    // A checkpoint creates a cold prefix. Give its first two successful calls
    // time to populate the cache before considering another threshold compaction.
    // Count persisted messages so restarting the runner cannot renew this grace.
    if(entry.type==='compaction')return completed>0&&completed<=CACHE_RECOVERY_TURNS;
    if(entry.type==='context_edit'||entry.type==='branch_summary'||entry.type==='model_change')return false;
    if(entry.type!=='message'||entry.message.role!=='assistant')continue;
    const message=entry.message;
    if(message.model!==route.id||message.provider!==route.provider||!['stop','toolUse'].includes(message.stopReason))return false;
    const {input,cacheRead,cacheWrite}=message.usage;
    const total=input+cacheRead+cacheWrite;
    const ratio=cacheRead/total;
    if(![input,cacheRead,cacheWrite].every(value=>Number.isFinite(value)&&value>=0)||total<=0||!Number.isFinite(ratio))return false;
    if(++completed>CACHE_RECOVERY_TURNS)return false;
    if(completed>1)continue;
    // Compare a short continuation with a cold pass over the removed history.
    // The hit ratio also charges the portion likely to miss. Summary output
    // and re-caching are additional costs on the compaction side.
    const removed=tokens-policy.compactionSettings.keepRecentTokens;
    // Re-evaluate at every boundary instead of charging sixteen hypothetical
    // turns up front. That made one cold checkpoint trigger repeated compaction
    // even when retaining four warm turns was cheaper than the next cold pass.
    const horizon=Math.min(4,remaining);
    const cached=removed*horizon*ratio;
    const uncached=removed*horizon*(1-ratio);
    // Use the actual price comparison; a separate 90% gate discarded economical
    // 80–89% continuations after tool results and repeatedly rebuilt warm history.
    if(removed>0&&horizon>0&&flashPeakCost(cached,uncached,0)<flashPeakCost(0,removed,0))return true;
  }
  return false;
}

/** Native pi owns the cut point, retained tool pairs, transcript and compaction entry. */
export function nativeCompactionExtension(opts:AgentRunnerOptions,health:CompactionHealth,remaining:()=>number=()=>Infinity):ExtensionFactory {
  return pi=>{
    pi.on('session_before_compact',async(event,ctx)=>{
      opts.modelPolicy?.setPurpose?.('compaction');
      health.error=undefined;
      // Each physical request gets its own deadline. The overall bound also
      // covers split summaries/retries, without ignoring task cancellation.
      const deadline=AbortSignal.timeout(COMPACTION_TIMEOUT_MS);
      const signal=AbortSignal.any([event.signal,deadline,...(opts.signal?[opts.signal]:[])]);
      const model=ctx.model??opts.model;
      const resilient=opts.contextLayout==='stable-prefix-v8'||opts.contextLayout==='stable-prefix-v7'||opts.contextLayout==='stable-prefix-v6'||opts.runtimeKind==='compaction';
      const tokens=event.preparation.tokensBefore;
      // Threshold maintenance can wait briefly when the real provider window
      // has ample room. Overflow and manual requests always require a valid checkpoint.
      const canDefer=resilient&&event.reason==='threshold'&&tokens>0&&tokens<=model.contextWindow/2;
      const latest=event.branchEntries.findLast(entry=>entry.type==='compaction'||entry.type==='custom'&&entry.customType===DEFERRED_COMPACTION);
      const saved=latest?.type==='custom'?latest.data as DeferredCompaction|undefined:undefined;
      const recovery=saved?.model===model.id&&saved.provider===model.provider?saved:undefined;
      const checkpoint=latest?.type==='compaction'?latest.details as Partial<DeferredCompaction>|undefined:undefined;
      const remembered=saved??checkpoint;
      const previousLimit=remembered?.model===model.id&&remembered.provider===model.provider?remembered.outputLimit:undefined;
      // The desired summary size is not the provider's total output budget:
      // reasoning can consume that budget even when requested thinking is off.
      const target=opts.summaryTargetTokens??4096;
      const firstLimit=Math.min(model.maxTokens,Math.max(8192,target*2));
      const extendedLimit=Math.min(model.maxTokens,Math.max(16384,target*4));
      let outputLimit=Math.min(extendedLimit,Math.max(firstLimit,Number.isFinite(previousLimit)?previousLimit!:firstLimit));
      try{
        signal.throwIfAborted();
        if(event.reason==='threshold'&&reuseWarmContext(opts,event.branchEntries,tokens,model.contextWindow,remaining())){
          health.cacheDeferred=(health.cacheDeferred??0)+1;
          return {cancel:true};
        }
        if(canDefer){
          if(recovery&&Date.now()<recovery.retryAt&&
              tokens<recovery.tokens+Math.max(8192,Math.ceil(recovery.tokens/4)))return {cancel:true};
        }
        const request=async(context:Parameters<typeof opts.modelRuntime.completeSimple>[1])=>{
          if(opts.summaryTargetTokens){
            const guide=resilient
              ?`摘要正文目标 ${Math.min(1600,Math.floor(target*0.55))} token，保留完整状态优先于目标长度。只保留继续执行所需的约束、决定、未完成事项、原始引用、版本与续读位置。已保存的结果只保留足以定位的真实引用和一句结论；没有可读引用的关键事实必须保留。合并重复内容，省略复述的日志、证据长文和回执。`
              :`摘要尽量控制在约 ${target} token 内；优先保留必要依据、未完成事项和可召回引用，不复制长篇原文。`;
            context={...context,messages:[{role:'system',content:guide,timestamp:Date.now()},...context.messages]};
          }
          // PI passes customInstructions to both the history and split-turn
          // prompts. Keep one copy there, inside the SDK summary request.
          for(let attempt=0;attempt<3;attempt++){
            signal.throwIfAborted();
            if(remaining()<=0)throw new Error('模型请求预算已用尽，保留原始会话等待恢复');
            health.requests++;
            health.lastOutputLimit=outputLimit;
            const requestDeadline=AbortSignal.timeout(REQUEST_TIMEOUT_MS);
            const requestSignal=AbortSignal.any([signal,requestDeadline]);
            const checkDeadline=()=>{
              signal.throwIfAborted();
              if(requestDeadline.aborted)throw new CompactionTimeoutError(`摘要单次请求超过 ${REQUEST_TIMEOUT_MS/1000} 秒，原始会话已保留`);
            };
            let response;
            try{
              response=await opts.modelRuntime.completeSimple(model,context,{signal:requestSignal,maxTokens:outputLimit,cacheRetention:'none',
                onPayload:async payload=>{await opts.onRequestSize?.(requestSize(payload),'compaction');}});
            }catch(error){
              await opts.modelPolicy?.onResponse({stopReason:requestSignal.aborted?'aborted':'error',errorMessage:error instanceof Error?error.message:'摘要模型请求失败'});
              checkDeadline();
              if(attempt<2&&await opts.modelPolicy?.retry(signal))continue;
              throw error;
            }
            // Each attempt, including failed summaries, is audited and counted exactly once.
            await opts.modelPolicy?.onResponse(response);
            const u=response.usage;
            if(u)await opts.onActivity?.({kind:'usage',input:u.input,output:u.output,cacheRead:u.cacheRead,cacheWrite:u.cacheWrite});
            if(response.stopReason==='error'){
              if([TOKEN_LIMIT_REACHED,TOKEN_USAGE_UNCERTAIN,USAGE_STORAGE_ERROR].some(code=>response.errorMessage?.startsWith(code)))
                throw new Error(response.errorMessage);
            }
            checkDeadline();
            if(response.stopReason==='error'){
              if(attempt<2&&await opts.modelPolicy?.retry(signal))continue;
              throw new Error('摘要模型请求失败');
            }
            if(response.content.some(b=>b.type==='toolCall'))
              throw new Error('摘要返回了工具调用，原始会话已保留');
            if(response.stopReason==='length'){
              if(attempt<2&&outputLimit<extendedLimit&&remaining()>0){
                outputLimit=extendedLimit;
                continue;
              }
              throw new CompactionLengthError(outputLimit);
            }
            if(response.stopReason!=='stop')throw new Error(`摘要未完整生成（${response.stopReason}），原始会话已保留`);
            const summary=response.content.filter(b=>b.type==='text').map(b=>b.text).join('\n').trim();
            if(!summary)throw new Error('摘要为空，原始会话已保留');
            return response;
          }
          throw new Error('摘要重试耗尽');
        };
        const project = (messages: typeof event.preparation.messagesToSummarize) => {
          const projected = opts.projectMessages?.(messages) ?? messages;
          const snapshots=compactBoundarySnapshots(projected);
          if(!opts.contextLayout)return snapshots;
          // These snapshots are complete replacements. Don't summarize multiple
          // obsolete copies from this range. Live state is rechecked on continuation.
          return projectRecallHistory(snapshots);
        };
        // PI can split a long turn at an assistant/tool boundary. Summarize its
        // omitted prefix and earlier history together when there's ample room.
        // The native cut, shortened working set, and tool pair all stay intact.
        const {messagesToSummarize,turnPrefixMessages,isSplitTurn,previousSummary}=event.preparation;
        const supportsCombinedSummary=opts.contextLayout==='stable-prefix-v5'||resilient;
        const checkpointMessages=isSplitTurn?[...messagesToSummarize,...turnPrefixMessages]:messagesToSummarize;
        const combined=supportsCombinedSummary&&event.reason!=='overflow'&&isSplitTurn&&turnPrefixMessages.length>0&&
          (previousSummary?.length??0)+checkpointMessages.reduce((total,message)=>total+estimateTokens(message),0)<model.contextWindow/2;
        // Reuse the SDK's exact summary format/file tracking while auditing each physical request.
        const previous=[...event.branchEntries].reverse().find(e=>e.type==='compaction');
        const details=previous?.type==='compaction'?previous.details as {policy?:string;readFiles?:string[];modifiedFiles?:string[];evidenceCheckpoint?:EvidenceCheckpoint}|undefined:undefined;
        const conditions=evidenceCheckpoint(checkpointMessages,details?.evidenceCheckpoint);
        const {fileOps}=event.preparation;
        if(details?.policy==='native'){
          for(const file of details.readFiles??[])fileOps.read.add(file);
          for(const file of details.modifiedFiles??[])fileOps.written.add(file);
        }
        const summarize=(unified:boolean)=>{
          const preparation={
            ...event.preparation,
            messagesToSummarize:project(unified?checkpointMessages:messagesToSummarize),
            turnPrefixMessages:unified?[]:project(turnPrefixMessages),
            isSplitTurn:isSplitTurn&&!unified,
          };
          const instructions=[event.customInstructions,opts.compactionInstructions,EVIDENCE_SUMMARY_RULE,
            unified?'生成一份可继续执行的检查点。准确保留被截去的当前请求、约束、已执行的动作与回执引用、未读位置，以及接下来要做的事。合并重复事项，每条只写一次，保留原始引用和版本。':undefined,
          ].filter(Boolean).join('\n\n')||undefined;
          return compact(preparation,model,undefined,undefined,instructions,signal,undefined,
            async(_model,context)=>{const response=await request(context);const stream=createAssistantMessageEventStream();stream.end(response);return stream;},
            undefined,{enabled:false,maxRetries:0,baseDelayMs:0});
        };
        let result;
        let unified=combined;
        try{result=await summarize(unified);}
        catch(error){
          const splitRequests=messagesToSummarize.length?2:1;
          if(!unified||!(error instanceof CompactionLengthError)||remaining()<splitRequests)throw error;
          // A single output ceiling may be too small for unusually dense history.
          // Retry only the summary, under the same remaining request budget.
          unified=false;
          result=await summarize(false);
        }
        return {compaction:{...result,summary:attachEvidenceCheckpoint(result.summary,conditions),details:{...result.details as object,evidenceCheckpoint:conditions,policy:'native',version:opts.platform?.policy.version,unified_summary:unified,
          model:model.id,provider:model.provider,outputLimit}}};
      }catch(error){
        // A task pause/SDK cancellation may arrive during next-turn compaction.
        // Preserve the original session and report cancellation, not a corrupt
        // summary. Only bounded threshold maintenance may defer a timeout.
        if(opts.signal?.aborted || event.signal.aborted){
          health.cancelled=(health.cancelled??0)+1;
          ctx.abort();
          return {cancel:true};
        }
        if(deadline.aborted&&error===deadline.reason)error=new CompactionTimeoutError(`摘要总处理超过 ${COMPACTION_TIMEOUT_MS/1000} 秒，原始会话已保留`);
        const recoverable=error instanceof CompactionLengthError||error instanceof CompactionTimeoutError?error:undefined;
        if(error instanceof CompactionTimeoutError)health.timedOut=(health.timedOut??0)+1;
        if(recoverable){
          try{
            pi.appendEntry<DeferredCompaction>(DEFERRED_COMPACTION,{model:model.id,provider:model.provider,tokens,retryAt:canDefer?Date.now()+DEFER_INTERVAL_MS:0,outputLimit});
            if(canDefer){
              health.deferred=(health.deferred??0)+1;
              await opts.onActivity?.({kind:'host_status',phase:'compaction_deferred',text:`${recoverable.message}。当前上下文仍有余量，继续使用现有历史，稍后重新压缩。`});
              return {cancel:true};
            }
          }catch{/* A failed host checkpoint still goes through the explicit cancellation below. */}
        }
        health.error=error instanceof Error?error:new Error('会话压缩失败');health.failed++;
        // Extension exceptions are swallowed by pi; explicitly cancel so default compaction cannot run.
        ctx.abort();
        return {cancel:true};
      }finally{opts.modelPolicy?.setPurpose?.('conversation');}
    });
    pi.on('session_compact',()=>{health.completed++;});
  };
}
