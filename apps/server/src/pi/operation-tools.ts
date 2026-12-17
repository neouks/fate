import type {ExtensionAPI,ExtensionFactory,ToolDefinition} from '@earendil-works/pi-coding-agent';
import {WorkerOperationJournal} from '../db/operation-journal.js';
import type {ToolRunContext} from '../tools/context.js';
import {saveToolOutput} from '../evidence/tool-outputs.js';
import {interruption,interruptionText,isBashTimeout} from '../db/operation-interruption.js';

// The SDK can be waiting for a tool before it finishes aborting the session.
// Deliver the host stop directly. Only the wrapper below may commit a receipt;
// a late resolve/reject must never overwrite an uncertain operation.
const RECEIPT_GRACE_MS=5_000;
async function awaitToolReceipt<T>(signal:AbortSignal|undefined,execute:()=>Promise<T>):Promise<T>{
  if(!signal)return execute();
  signal.throwIfAborted();
  let timer:ReturnType<typeof setTimeout>|undefined;
  let onAbort!:()=>void;
  const missing=new Promise<never>((_,reject)=>{
    onAbort=()=>{
      timer=setTimeout(()=>reject(new Error('取消后 5 秒仍未收到工具回执，外部执行结果待核对')),RECEIPT_GRACE_MS);
      timer.unref();
    };
    signal.addEventListener('abort',onAbort,{once:true});
  });
  try{return await Promise.race([execute(),missing]);}
  finally{signal.removeEventListener('abort',onAbort);clearTimeout(timer);}
}

/** PI's edit matcher throws these errors before its first writeFile call. */
function isEditPreconditionFailure(error:unknown):error is Error {
  if(!(error instanceof Error))return false;
  return [
    /^Could not find (?:the exact text|edits\[\d+\]) in .+\. The (?:old text|oldText) must match exactly including all whitespace and newlines\.$/s,
    /^Found \d+ occurrences of (?:the text|edits\[\d+\]) in .+\. (?:The text must be unique|Each oldText must be unique)\. Please provide more context to make it unique\.$/s,
    /^(?:oldText|edits\[\d+\]\.oldText) must not be empty in .+\.$/s,
    /^edits\[\d+\] and edits\[\d+\] overlap in .+\. Merge them into one edit or target disjoint regions\.$/s,
    /^No changes made to .+\. The replacements? produced identical content\.(?: This might indicate an issue with special characters or the text not existing as expected\.)?$/s,
  ].some(pattern=>pattern.test(error.message));
}

/** Wrap execution only; native pi validation, guards, batches, messages and cancellation stay intact. */
export function journalTools(journal:WorkerOperationJournal,ctx:ToolRunContext,effectful:ReadonlySet<string>){
  const active=new Set<{signal?:AbortSignal;steering:boolean}>();
  const wrap=(tool:ToolDefinition):ToolDefinition=>{
    if(['shell_read','shell_close'].includes(tool.name))return {...tool,async execute(...args){
      const result=await tool.execute(...args);await journal.observeTerminal(result);return result;
    }};
    if(!effectful.has(tool.name)&&!tool.name.startsWith('mcp__'))return tool;
    return {...tool,async execute(...args){
      ctx.signal?.throwIfAborted();
      args[2]?.throwIfAborted();
      const cancellation={signal:args[2],steering:false};
      active.add(cancellation);
      try {
        const receipt=await journal.begin(tool.name,args[0],args[1]);
        if(receipt.replay!==undefined){
          const original=receipt.replay as Awaited<ReturnType<ToolDefinition['execute']>>;
          if(['shell_open','shell_send'].includes(tool.name))return {isError:true,content:[{type:'text',text:`operation:${receipt.id} 已有返回，但原终端句柄随旧执行器退出而失效；未重新执行命令。通过 context_get 读取历史输出，不可沿用旧 session_id。`}],details:undefined};
          return {...original,content:[{type:'text',text:`【复用 operation:${receipt.id} 的已保存返回；本次没有执行工具，不代表外部当前状态已重新验证】`},...original.content]};
        }
        let phase:'tool_execution'|'receipt_persistence'='tool_execution';
        let entered=false;
        try{
          let result:Awaited<ReturnType<ToolDefinition['execute']>>;
          try{
            const deadline=tool.name==='http_request'?AbortSignal.timeout(60_000):undefined;
            const signals=[ctx.signal,args[2],deadline].filter((s):s is AbortSignal=>!!s);
            const signal=signals.length?AbortSignal.any(signals):undefined;
            signal?.throwIfAborted();
            entered=true;
            const update=args[3];
            if(update)args[3]=chunk=>{if(!signal?.aborted)update(chunk);};
            args[2]=signal;
            result=await awaitToolReceipt(signal,()=>tool.execute(...args));
            // A domain tool can translate cancellation into a normal error result.
            // Never treat that as proof of completion on a host stop or deadline.
            ctx.signal?.throwIfAborted();
            // The HTTP deadline can expire while approval is pending. A returned
            // refusal is a settled receipt, not a lost response from the target.
            if((result.details as {outcome?:string}|undefined)?.outcome!=='gate_blocked')deadline?.throwIfAborted();
          }catch(error){
            // Native cancellation has settled and returned an explicit error. It is
            // not a lost executor receipt, nor proof that prior effects rolled back.
            if(cancellation.steering&&!ctx.signal?.aborted&&args[2]?.aborted&&
              (error===args[2].reason||error instanceof Error&&
                (error.name==='AbortError'||/(?:^|\n)Command aborted\s*$/.test(error.message)))){
              result={isError:true,content:[{type:'text',text:(error instanceof Error?error.message:String(error))+
                `\n\noperation:${receipt.id} 已因纠偏取消，当前调用已返回；${entered?'以上可能包含部分输出，取消前的外部效果仍需核对。':'工具尚未进入执行。'}后续新调用可继续；不要自动重放这条命令或请求，先核对已有结果。`}],
                details:{outcome:'steering_cancelled',partial:entered,side_effects:entered?'unknown':'none',automatic_retry:false}};
            // PI throws after the local shell timeout has settled. This is a failed
            // tool receipt, not a lost executor. Preserve output and let the model
            // inspect it; do not retry the command or claim its effects rolled back.
            }else if(ctx.signal?.aborted||args[2]?.aborted)throw error;
            else if(tool.name==='bash'&&isBashTimeout(error)){
              result={isError:true,content:[{type:'text',text:error.message+'\n\n命令超时；以上为已捕获的部分输出。此前步骤可能已经执行，重试前先核对已有结果。'}],
                details:{outcome:'timeout',partial:true,side_effects:'unknown'}};
            }else if(tool.name==='edit'&&isEditPreconditionFailure(error)){
              result={isError:true,content:[{type:'text',text:error.message}],details:{outcome:'edit_precondition_failed',side_effects:'none'}};
            }else throw error;
          }
          phase='receipt_persistence';
          const raw=JSON.stringify(result);
          const saved=Buffer.byteLength(raw)>64*1024
            ? {...result,content:[{type:'text',text:JSON.stringify(await saveToolOutput(ctx.db,ctx,tool.name,args[0],raw))}],
              details:(result.details as {outcome?:string}|undefined)?.outcome==='steering_cancelled'?result.details:undefined}
            :result;
          await journal.finish(receipt.id,saved,result.isError===true);
          return result;
        }catch(error){
          const detail=interruption(error,entered?phase:'before_execution',ctx.signal?.aborted?ctx.signal:args[2],tool.name);
          let persistenceError='';
          try{await journal.uncertain(receipt.id,detail);}catch(failure){persistenceError=`\n中断说明保存失败：${failure instanceof Error?failure.message:String(failure)}`;}
          const text=interruptionText(receipt.id,detail,false)+persistenceError;
          // A live PI turn can consume an error result and finish its summary.
          // Keep host/SDK cancellation and journal failures on the exception path.
          if(ctx.signal?.aborted||cancellation.signal?.aborted||persistenceError)
            throw new Error(text,{cause:error});
          return {isError:true,content:[{type:'text',text}],
            details:{outcome:'operation_uncertain',operation_id:receipt.id,phase:detail.phase,reason:detail.reason,
              side_effects:'unknown',automatic_retry:false}};
        }
      }finally{active.delete(cancellation);}
    }};
  };
  return Object.assign(wrap,{interruptForSteering(){
    for(const call of active)if(call.signal&&!call.signal.aborted)call.steering=true;
  }});
}

/** Also covers dynamically registered MCP tools and native interactive shell tools. */
export function wrapRegisteredTools(factory:ExtensionFactory,wrap:(tool:ToolDefinition)=>ToolDefinition):ExtensionFactory{
  return pi=>factory(new Proxy(pi,{get(target,key){
    if(key==='registerTool')return (tool:Parameters<ExtensionAPI['registerTool']>[0])=>target.registerTool(wrap(tool as ToolDefinition) as Parameters<ExtensionAPI['registerTool']>[0]);
    return Reflect.get(target,key);
  }}));
}

/** The default-loadout SDK mode restores native declarations; registration still obeys the host allowlist. */
export function restrictRegisteredTools(factory:ExtensionFactory,permitted:(name:string)=>boolean):ExtensionFactory{
 return pi=>factory(new Proxy(pi,{get(target,key){
  if(key==='registerTool')return (tool:Parameters<ExtensionAPI['registerTool']>[0])=>{if(permitted(tool.name))target.registerTool(tool);};
  return Reflect.get(target,key);
 }}));
}
