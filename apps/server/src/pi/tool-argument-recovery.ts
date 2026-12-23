import {createHash} from 'node:crypto';
import type {ContextEvent,ToolDefinition} from '@earendil-works/pi-coding-agent';

export const ARGUMENT_RECOVERY_ENTRY='fate_tool_argument_recovery_v1';
export const ARGUMENT_TOOL_LIMIT=3;
export const ARGUMENT_RUN_LIMIT=6;
type State={total:number;failures:Record<string,number>;pending?:string;queued?:string[];last_tool?:string};

// Compare PI's parsed values with the declared adapter's output, not with the
// original transcript. This also catches coercion inside unions and local $refs.
// The only omission PI may introduce is a non-nullable optional placeholder.
function changedArgument(before:unknown,after:unknown,path='arguments'):string|undefined{
  if(Object.is(before,after))return;
  if(before&&after&&typeof before==='object'&&typeof after==='object'&&Array.isArray(before)===Array.isArray(after)){
    const next=after as Record<string,unknown>;
    for(const [key,value] of Object.entries(before)){
      if(value===null&&!Array.isArray(before)&&!Object.hasOwn(next,key))continue;
      const issue=changedArgument(value,Object.hasOwn(next,key)?next[key]:undefined,Array.isArray(before)?`${path}[${key}]`:`${path}.${key}`);
      if(issue)return issue;
    }
    if(Object.keys(next).every(key=>Object.hasOwn(before,key)))return;
  }
  const type=(v:unknown)=>Array.isArray(v)?'array':v===null?'null':typeof v;
  return `${path} 不符合工具声明。收到 ${type(before)}，校验会将其转换为 ${type(after)}，本次未执行。请直接提供正确的 JSON 值。`;
}

export function trackPreparedArguments(){
  const prepared=new WeakMap<object,unknown>();
  return {
    wrap(tool:ToolDefinition):ToolDefinition{
      const prepare=tool.prepareArguments;
      if(!prepare)return tool;
      return {...tool,prepareArguments(input){
        // PI passes the transcript's original object to the adapter. Allow
        // normalization without letting in-place edits rewrite that evidence.
        const value=prepare(structuredClone(input));
        if(input&&typeof input==='object')prepared.set(input,value);
        return value;
      }};
    },
    issue(input:object,actual:unknown,definition:ToolDefinition){
      if(prepared.has(input)){
        const value=prepared.get(input);
        prepared.delete(input);
        return changedArgument(value,actual);
      }
      // SDK-owned definitions (e.g. edit) may adapt legacy shapes themselves.
      if(!definition.prepareArguments)return changedArgument(input,actual);
    },
  };
}

/** Keep the authorized catalogue intact. Protocol controls limit parallelism,
 * but the host still rejects a different tool or multiple calls as a unit. */
export function focusToolCorrection(payload:unknown,name:string):unknown{
  if(!payload||typeof payload!=='object')return payload;
  const body=payload as Record<string,unknown>;
  if(!Array.isArray(body.tools))return payload;
  const tool=body.tools.find((t:any)=>(t?.function??t)?.name===name);
  if(!tool)return payload;
  if(tool.input_schema)return {...body,tool_choice:{type:'auto',disable_parallel_tool_use:true}};
  return {...body,parallel_tool_calls:false,...(body.tool_choice!==undefined?{tool_choice:'auto'}:{})};
}

export const CORRECTION_NOTICE='host_argument_correction_v1';
const correctionHeader='【本次参数纠正】';
export function isCorrectionNotice(content:unknown){
  const text=Array.isArray(content)&&content.length===1?content[0]?.text:content;
  return typeof text==='string'&&text.startsWith(correctionHeader);
}
export function correctionNotice(name:string){
  return correctionHeader+'仅对紧接的下一条回复有效，之后自动失效。仅纠正 '+name+'，整条回复最多调用一次。按该工具的失败回执和声明重建完整参数。多次调用或调用其他工具将整组拒绝。勿重放成功项，缺少必要信息时仅用正文说明。';
}

/** Present the same facts from the first request onwards. Keep transient
 * controls in the audit receipt, with one separate, turn-scoped notice. */
export function projectArgumentFeedback(messages:ContextEvent['messages']){
  return messages.map(message=>{
    if(message.role!=='toolResult'||!message.isError||message.content.length!==1||
      (message.details as {outcome?:string}|undefined)?.outcome!=='argument_validation')return message;
    const content=message.content[0];
    if(content?.type!=='text')return message;
    try{
      const receipt=JSON.parse(content.text);
      if(receipt?.error_code!=='TOOL_ARGUMENT_INVALID'||receipt.executed!==false||!receipt.next_tool)return message;
      const {next_tool,correction,recovery,...history}=receipt;
      return {...message,content:[{type:'text' as const,text:JSON.stringify(history)}]};
    }catch{return message;}
  });
}

/** Counts contract failures, not external operation failures. Other successful
 * tools and changing bad values must not reset this budget. */
export class ToolArgumentRecovery {
  private state:State={total:0,failures:{}};
  restore(value:unknown){
    const saved=value as State|undefined;
    if(!saved||!Number.isSafeInteger(saved.total)||saved.total<0||!saved.failures||typeof saved.failures!=='object')return;
    const name=(value:unknown)=>typeof value==='string'&&value.length>0&&value.length<=256?value:undefined;
    const queued=Array.isArray(saved.queued)?saved.queued.filter(n=>name(n)&&n!==saved.pending).slice(0,ARGUMENT_RUN_LIMIT):[];
    this.state={total:Math.min(saved.total,ARGUMENT_RUN_LIMIT),pending:name(saved.pending),queued,last_tool:name(saved.last_tool),failures:Object.fromEntries(Object.entries(saved.failures)
      .filter(([key,n])=>/^[a-f0-9]{64}$/.test(key)&&Number.isSafeInteger(n)&&n>0).slice(0,128)
      .map(([key,n])=>[key,Math.min(n,ARGUMENT_TOOL_LIMIT)]))};
  }
  reset(){this.state={total:0,failures:{}};}
  get pending(){return this.state.pending;}
  get exhaustedTool(){return this.state.total>=ARGUMENT_RUN_LIMIT||Object.values(this.state.failures).some(n=>n>=ARGUMENT_TOOL_LIMIT)?this.state.last_tool:undefined;}
  resolve(name:string){if(this.state.pending===name)this.state.pending=this.state.queued?.shift();}
  snapshot(){return structuredClone(this.state);}
  reject(name:string,schema:unknown,error:string,invalidJSON=false){
    const key=createHash('sha256').update(JSON.stringify([name,schema],(_key,value)=>
      value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])):value)).digest('hex');
    const stopped=this.exhaustedTool;
    const count=this.state.failures[key]=Math.min((this.state.failures[key]??0)+1,ARGUMENT_TOOL_LIMIT);
    this.state.total=Math.min(this.state.total+1,ARGUMENT_RUN_LIMIT);
    if(!stopped){
      this.state.pending??=name;
      if(this.state.pending!==name&&!this.state.queued?.includes(name))(this.state.queued??=[]).push(name);
      this.state.last_tool=name;
    }
    const exhausted=!!this.exhaustedTool;
    // Never echo the full rejected arguments (which can include tokens, evidence
    // and large scripts). PI's original assistant call remains in the audit log.
    const issue=invalidJSON?'工具参数不是完整有效的 JSON 对象。':error.split('\n\nReceived arguments:')[0]!.slice(0,1600);
    return {exhausted,text:JSON.stringify({error_code:'TOOL_ARGUMENT_INVALID',phase:'argument_validation',executed:false,
      tool:name,issue,attempt:count,tool_limit:ARGUMENT_TOOL_LIMIT,run_failures:this.state.total,run_limit:ARGUMENT_RUN_LIMIT,
      next_tool:exhausted?undefined:this.state.pending,
      correction:exhausted?undefined:{tool:this.state.pending,max_tool_calls:1,scope:'entire_response',
        other_tools_allowed:false,normal_tools_resume:'after_pending_corrections'},
      recovery:exhausted?'参数纠正预算已耗尽；停止新操作，保存已有结果并报告工具与缺失信息。':
        `当前处于参数纠错阶段：下一条响应最多只能包含一个工具调用，且必须为 ${this.state.pending}；禁止同时提交同名工具的第二次调用或任何其他工具调用，否则整组均不执行并消耗一次纠正机会。这是临时限制，待纠正项全部通过后解除本次纠错限制。检查字段名、必填项和类型。不得猜补事实、证据、标识符或重复成功操作。缺少信息时可仅用正文说明阻塞。`})};
  }
}
