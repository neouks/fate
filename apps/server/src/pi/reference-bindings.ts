import {CORRECTION_NOTICE,isCorrectionNotice} from './tool-argument-recovery.js';

/** Opt-in for paged reads. This symbol never goes on the wire. */
export const referenceReads=Symbol('reference-bound paged reads');
type Row=Record<string,unknown>;
const row=(x:unknown):x is Row=>!!x&&typeof x==='object'&&!Array.isArray(x);
const validRef=(x:unknown):x is string=>typeof x==='string'&&/^[\w:-]{1,128}$/.test(x);
const version=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
function parse(text:unknown){
  if(typeof text!=='string'||text.length>131072)return;
  try{const value:unknown=JSON.parse(text);if(row(value))return value;}catch{/* text has no coordinates */}
}

// Only read structured coordinates. Never search prose, nested document
// content, model reasoning, or a previous model call for a version number.
function collect(messages:readonly unknown[],name:string){
  const pairs=new Map<string,number>();
  const calls=new Map<string,{name:string,args:Row}>();
  const retry=new Set<string>();
  function remember(ref:unknown,v:unknown){
    if(!validRef(ref)||!version(v))return;
    pairs.delete(ref);
    pairs.set(ref,v);
  }
  // Boundaries are emitted as initial snapshots, row blocks and deltas.
  // Only paired fields on one object count. Never parse strings within it.
  function coordinates(value:unknown,depth=0){
    if(!value||typeof value!=='object'||depth>12)return;
    if(row(value))remember(value.ref,value.version);
    for(const child of Object.values(value))coordinates(child,depth+1);
  }
  for(const m of messages){
    if(!row(m))continue;
    if(m.role==='user'||m.role==='custom'){
      // A real follow-up ends the retry boundary. A host correction after
      // preflight rejection still belongs to the same failed operation.
      if(m.customType!==CORRECTION_NOTICE&&!isCorrectionNotice(m.content))retry.clear();
      const parts=Array.isArray(m.content)?m.content:[{text:m.content}];
      // Platform context blocks have a heading followed by a JSON line.
      for(const part of parts){
        if(typeof part?.text!=='string')continue;
        for(const line of part.text.split('\n')){
          if(!line.startsWith('{'))continue;
          const data=parse(line);
          if(!data)continue;
          if(data.graph_access||data.changes||data.state||data.updates||data.items)coordinates(data);
        }
      }
    }
    if(m.role==='assistant'){
      calls.clear();
      // PI supplies structured calls before any provider conversion. The
      // transcript replay utility also accepts historical Chat recordings.
      for(const part of Array.isArray(m.content)?m.content:[]){
        if(part?.type==='toolCall'&&typeof part.id==='string'&&typeof part.name==='string'&&row(part.arguments)&&!part.argumentsError)
          calls.set(part.id,{name:part.name,args:part.arguments});
      }
      if(Array.isArray(m.tool_calls))for(const call of m.tool_calls){
        if(typeof call?.id!=='string'||typeof call.function?.name!=='string')continue;
        const args=parse(call.function.arguments);
        if(args)calls.set(call.id,{name:call.function.name,args});
      }
      if(![...calls.values()].some(call=>call.name===name))retry.clear();
    }
    const id=m.role==='toolResult'?m.toolCallId:m.role==='tool'?m.tool_call_id:undefined;
    if(typeof id!=='string')continue;
    const call=calls.get(id);
    if(!call)continue;
    calls.delete(id);
    const content=Array.isArray(m.content)&&m.content.length===1?m.content[0]?.text:m.content;
    const data=parse(content);
    if(call.name===name&&data?.error_code==='TOOL_ARGUMENT_INVALID'&&data.executed===false)continue;
    if(call.name===name)retry.clear();
    if(!data||!Array.isArray(data.items))continue;
    if(call.name!==name){
      if(data.detail_tool===name&&!data.error)for(const item of data.items)remember(item?.ref,item?.version);
      continue;
    }
    const inputs=call.args.items;
    if(!Array.isArray(inputs)||inputs.length!==data.items.length||
      data.items.some((item,i)=>!validRef(item?.ref)||item.ref!==inputs[i]?.ref))continue;
    for(const item of data.items){
      if(item.error_code==='READ_VERSION_CHANGED'){
        pairs.delete(item.ref);
        if(Array.isArray(item.read_options)&&item.read_options.some((p:unknown)=>row(p)&&p.ref===item.ref&&p.version===item.current_version))
          remember(item.ref,item.current_version);
        if(data.failed===1&&inputs.length>1&&data.succeeded===inputs.length-1)
          retry.add(item.ref);
        continue;
      }
      if(item.error||item.error_code)continue;
      const page=item.current_page??item;
      const coord=page.read_receipt?.coordinate;
      if(coord&&coord.ref===item.ref&&page.ref===item.ref&&coord.version===page.version)remember(item.ref,page.version);
    }
  }
  return {pairs,retry};
}

/** Capture read locks for one dispatch only. The static declaration and the
 * conversation belong to PI and never carry a generated version allowlist. */
export function createReferenceGuard(messages:readonly unknown[],enabled:ReadonlySet<string>){
  const checks=new Map<string,(args:unknown)=>string|undefined>();
  for(const name of enabled){
    const {pairs,retry}=collect(messages,name);
    // Preserve the existing window and the option of reading without a lock.
    const bound=new Map([...pairs].slice(-128));
    checks.set(name,args=>{
      if(!row(args)||!Array.isArray(args.items))return;
      let retries=0;
      for(const [i,x] of args.items.entries()){
        if(!row(x)||typeof x.ref!=='string')continue;
        if(x.version!==undefined&&bound.get(x.ref)!==x.version)return 'items['+i+'].version 与本轮 ref 的可用版本不匹配';
        if(retry.has(x.ref))retries++;
      }
      if(retries&&retries!==args.items.length)return 'items 不能混合版本冲突重试和其他来源';
    });
  }
  return (name:string,args:unknown)=>checks.get(name)?.(args);
}
