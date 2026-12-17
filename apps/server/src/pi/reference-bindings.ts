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
function collect(messages:unknown[],name:string){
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
    if(m.role==='user'){
      // A real follow-up ends the retry boundary. A host correction after
      // preflight rejection still belongs to the same failed operation.
      if(typeof m.content!=='string'||!m.content.startsWith('【本次参数纠正】'))retry.clear();
      // Platform context blocks have a heading followed by a JSON line.
      const parts=Array.isArray(m.content)?m.content:[{text:m.content}];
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
      if(!Array.isArray(m.tool_calls)||!m.tool_calls.some(c=>c?.function?.name===name))retry.clear();
      if(Array.isArray(m.tool_calls))for(const call of m.tool_calls){
        if(typeof call?.id!=='string'||typeof call.function?.name!=='string')continue;
        const args=parse(call.function.arguments);
        if(args)calls.set(call.id,{name:call.function.name,args});
      }
    }
    if(m.role!=='tool'||typeof m.tool_call_id!=='string')continue;
    const call=calls.get(m.tool_call_id);
    if(!call)continue;
    calls.delete(m.tool_call_id);
    const data=parse(m.content);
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

/** Generate the model schema and the dispatch guard from the same request
 * snapshot. The static tool schema, audit messages and model arguments stay intact. */
export function bindReferenceTools(payload:unknown,enabled:ReadonlySet<string>){
  const checks=new Map<string,(args:unknown)=>string|undefined>();
  const issue=(name:string,args:unknown)=>checks.get(name)?.(args);
  if(!enabled.size||!row(payload)||!Array.isArray(payload.tools)||!Array.isArray(payload.messages))return {payload,issue};
  const messages=payload.messages;
  const tools=payload.tools.map(tool=>{
    const fn=tool?.function;
    if(!fn||!enabled.has(fn.name)||fn.strict===true)return tool;
    const schema=fn.parameters,list=schema?.properties?.items,item=list?.items;
    if(list?.type!=='array'||item?.type!=='object'||item.properties?.version?.type!=='integer'||
      item.properties.ref?.type!=='string'||!Array.isArray(item.required)||!item.required.includes('ref')||
      item.required.includes('version')||item.anyOf||list.anyOf)return tool;
    const {pairs,retry}=collect(messages,fn.name);
    // Bound schema growth. First pages without a lock are always available.
    const bound=new Map([...pairs].slice(-128));
    const groups=new Map<number,string[]>();
    for(const [ref,v] of bound){
      const refs=groups.get(v)??[];
      refs.push(ref);
      groups.set(v,refs);
    }
    const anyOf=[{not:{required:['version']}},...Array.from(groups,([v,refs])=>({
      required:['version'],properties:{ref:{enum:refs},version:{enum:[v]}},
    }))];
    const refRule={enum:[...retry]};
    // A retry can be skipped entirely. If chosen, keep it separate from
    // fresh reads and never resubmit the successful half of a mixed batch.
    const separate=retry.size?{anyOf:[
      {items:{properties:{ref:refRule}}},
      {items:{properties:{ref:{not:refRule}}}},
    ]}:{};
    const next={...list,...separate,items:{...item,anyOf}};
    checks.set(fn.name,args=>{
      if(!row(args)||!Array.isArray(args.items))return;
      let retries=0;
      for(const [i,x] of args.items.entries()){
        if(!row(x)||typeof x.ref!=='string')continue;
        if(x.version!==undefined&&bound.get(x.ref)!==x.version)return 'items['+i+'].version 与本轮 ref 的可用版本不匹配';
        if(retry.has(x.ref))retries++;
      }
      if(retries&&retries!==args.items.length)return 'items 不能混合版本冲突重试和其他来源';
    });
    return {...tool,function:{...fn,parameters:{...schema,properties:{...schema.properties,items:next}}}};
  });
  return {payload:checks.size?{...payload,tools}:payload,issue};
}
