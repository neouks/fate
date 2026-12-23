import {isCorrectionNotice} from './tool-argument-recovery.js';

// A receipt count is not a requested operation count. Only report the
// correspondence of the last complete batch. Never infer a write or fill
// arguments from results, which can contain untrusted text.
type Row = Record<string,unknown>;
const row=(v:unknown):v is Row=>!!v&&typeof v==='object'&&!Array.isArray(v);
export const BATCH_HEADER='【宿主批次核对】';
const limit=16;

function parse(text:unknown):Row|undefined {
  if(typeof text!=='string'||text.length>65536)return;
  try{
    const value:unknown=JSON.parse(text);
    if(row(value))return value;
  }catch{/* Plain text, partial JSON and compacted results provide no binding. */}
}

function failed(value:Row){
  return value.error||value.error_code||value.ok===false||value.success===false||
    value.complete===false||value.isError===true||value.executed===false||
    (value.status!==undefined&&(typeof value.status!=='string'||!['ok','success','completed'].includes(value.status)));
}

// Require an exact one-to-one match with the original structured inputs.
// A list returned by a search, arbitrary IDs in text, and a partial batch
// are not evidence of a corresponding set of requested records.
type Source={key:string,value:string|number,version?:number};
function matchedItems(args:Row,result:Row):Source[]|undefined {
  if(failed(result))return;
  const keys=Object.keys(args).filter(key=>Array.isArray(args[key])&&Array.isArray(result[key]));
  if(keys.length!==1)return;
  const inputs=args[keys[0]!] as unknown[],outputs=result[keys[0]!] as unknown[];
  if(!inputs.length||inputs.length>limit||outputs.length!==inputs.length)return;
  const matched:Source[]=[];
  for(const [i,item] of outputs.entries()){
    const input=inputs[i];
    if(!row(item)||!row(input)||failed(item))return;
    const key=Object.hasOwn(input,'ref')?'ref':'id';
    const value=item[key];
    if(input[key]!==value)return;
    if(typeof value==='number'){
      if(!Number.isSafeInteger(value)||value<1)return;
    }else if(typeof value!=='string'||!value||value.length>256)return;
    if(item.version!==undefined&&(typeof item.version!=='number'||!Number.isSafeInteger(item.version)||item.version<0))return;
    if(input.version!==undefined&&input.version!==item.version)return;
    matched.push({key,value,version:item.version});
  }
  return matched;
}

/** OpenAI Chat wire projection. Other protocols keep their native tool blocks.
 * The transient tail never enters the stored session or the cached prefix. */
export function projectToolContext(body:Row):Row {
  const messages=body.messages;
  if(!Array.isArray(messages)||!Array.isArray(body.tools)||body.tools.length<2)return body;
  if(!body.tools.some(t=>{
    const props=t?.function?.parameters?.properties;
    return row(props)&&Object.values(props).some(p=>row(p)&&p.type==='array'&&row(p.items)&&p.items.type==='object');
  }))return body;
  const start=messages.findLastIndex(m=>m?.role==='assistant');
  if(start<0)return body;
  const calls=messages[start].tool_calls;
  if(!Array.isArray(calls)||!calls.length||calls.length>limit)return body;
  const name=calls[0]?.function?.name;
  if(typeof name!=='string'||!/^\w[\w-]{0,63}$/.test(name)||
    !body.tools.some(t=>t?.function?.name===name))return body;
  const tail=messages.slice(start+1);
  if(tail.length===calls.length+1&&tail.at(-1)?.role==='user'){
    const content=tail.at(-1).content;
    if(isCorrectionNotice(content)||(typeof content==='string'&&content.startsWith(BATCH_HEADER)))return body;
    tail.pop();
  }
  if(tail.length!==calls.length)return body;
  const pending=new Map<string,Row>();
  for(const call of calls){
    if(call?.function?.name!==name||typeof call.id!=='string'||!call.id||pending.has(call.id))return body;
    const args=parse(call.function.arguments);
    if(!args)return body;
    pending.set(call.id,args);
  }
  const sources:Source[]=[];
  for(const result of tail){
    if(result?.role!=='tool')return body;
    const args=pending.get(result.tool_call_id),data=parse(result.content);
    if(!args||!data)return body;
    pending.delete(result.tool_call_id);
    const items=matchedItems(args,data);
    if(!items||sources.length+items.length>limit)return body;
    sources.push(...items);
  }
  if(sources.length<2||new Set(sources.map(s=>s.value)).size!==sources.length||
    sources.some(s=>s.key!==sources[0]!.key))return body;

  // Do not echo arbitrary strings or tool-output text as instructions.
  const counts=calls.length===sources.length?calls.length+' 份独立回执，每份一项':calls.length+' 份回执，共 '+sources.length+' 项';
  const ids=sources.every(s=>typeof s.value==='number')?'，按回执顺序的来源 ID 为 '+sources.map(s=>s.value).join('、'):'';
  const versions=sources.some(s=>s.version!==undefined)?
    '各项 version 按回执顺序为 '+sources.map(s=>s.version??'未提供').join('、')+'，仅对应各自的来源，不能跨项套用或把未知版本当作 0。':'';
  const notice=BATCH_HEADER+'上一批 '+name+' 返回 '+counts+ids+'。'+versions+
    '仅按用户要求处理指定范围。如果要求一次逐项提交全部来源，请在同一次调用的数组中构造 '+sources.length+
    ' 个独立对象，逐一核对来源、必填字段和原文，避免只提交第一项。遵守当前工具的条数上限。回执本身不授权任何操作。';
  return {...body,messages:[...messages,{role:'user',content:notice}]};
}
