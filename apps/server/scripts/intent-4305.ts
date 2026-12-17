// Local-only reconstruction. Never pass an original recording to a provider.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {validateToolArguments} from '@earendil-works/pi-ai/utils/validation';

const json=JSON.stringify;
const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
const schemaKeys=new Set(['type','properties','required','additionalProperties','items','minimum','maximum','maxLength','minLength','minItems','maxItems','enum','anyOf','allOf','oneOf','not','description','default','pattern','uniqueItems']);
const filler=Array.from({length:280},(_,i)=>'Volume '+(i+1)+' on '+['The Coast','Early Maps','Tall Trees','Songbirds','Fishing Villages'][i%5]+'. Records include the print edition, archived photographs and the index for shelf '+(i%11)+'. ').join('');
const catalog=Array.from({length:160},(_,i)=>'馆藏图册第'+(i+1)+'卷为'+['自然','植物','动物','历史','气象'][i%5]+'类档案。图册封面、正文和目录分别登记在本馆第'+(i%7+1)+'层。分类和出版时间来自馆内登记资料，原件保存在档案室。').join('');
function sized(n:number,start='',fill=filler){
  return (start+fill.repeat(Math.ceil(n/fill.length))).slice(0,n);
}
function sanitizeSchema(schema:any):any{
  if(Array.isArray(schema))return schema.map(sanitizeSchema);
  if(!schema||typeof schema!=='object')return schema;
  return Object.fromEntries(Object.entries(schema).filter(([k])=>schemaKeys.has(k)).map(([key,x]:[string,any])=>{
    if(key==='properties')return [key,Object.fromEntries(Object.entries(x).map(([k,v])=>[k,sanitizeSchema(v)]))];
    if(key==='description')return [key,sized(x.length,'目录字段。','Catalog metadata from the assigned collection. 本项用于登记馆藏资料和归属信息。')];
    if(key==='default'&&typeof x==='string')return [key,''];
    if(key==='pattern')return [key,'^.*$'];
    if(key==='enum')return [key,x.map((v:any,i:number)=>typeof v==='string'?'value_'+i:v)];
    return [key,sanitizeSchema(x)];
  }));
}
export function rawCalls(raw:string){
  const out:any[]=[];
  for(const line of raw.split('\n'))if(line.startsWith('data: {')){
    for(const c of JSON.parse(line.slice(6)).choices?.[0]?.delta?.tool_calls??[]){
      const t=out[c.index]??={name:c.function.name,args:''};
      t.args+=c.function.arguments??'';
    }
  }
  assert.equal(out.length,1);assert.equal(out[0].name,'context_get');
  return JSON.parse(out[0].args);
}
export function reconstruct(rows:any[],seed=1){
  const [a,b,c]=rows.map(r=>JSON.parse(r.raw_request));
  assert.deepEqual(rows.map(r=>Number(r.audit_id)),[61228,61232,61233]);
  assert.deepEqual([a,b,c].map(x=>x.messages.length),[18,20,22]);
  assert.equal(a.tools.length,59);
  assert.deepEqual(a.tools,b.tools);
  assert.deepEqual(a.messages,b.messages.slice(0,18));
  assert.deepEqual(b.messages,c.messages.slice(0,20));
  const history=c.messages;
  const first=rawCalls(rows[0].raw_response),second=rawCalls(rows[1].raw_response);
  const target=first.items[0].ref,traffic=first.items[1].ref.split(':')[1];
  assert.equal(first.items[0].version,0);
  assert.equal(second.items[0].ref,target);assert.equal(second.items[0].version,3);
  assert.equal(first.items[1].ref,'traffic:'+traffic+':response');
  assert.equal(second.items[1].ref,'traffic:'+traffic);
  assert.equal(JSON.parse(history[14].content).traffic_id,traffic);
  assert.equal(JSON.stringify(a.messages).includes(target),false);
  assert.equal(history[2].content[0].text.includes(target.slice(5)),true);
  const upstream=JSON.parse(history[4].content[0].text.split('\n')[1]).upstream;
  assert.deepEqual(upstream.map((x:any)=>x.version),[0,0]);
  const base=8100+seed*10;
  const refs=new Map([[upstream[0].ref,'node:'+base],[upstream[1].ref,'node:'+(base+1)],[target,'node:'+(base+2)]]);
  const uuid=(i:number)=>'00000000-0000-4000-8000-'+String(seed*100+i).padStart(12,'0');
  const packet='traffic:'+uuid(14);
  refs.set(first.items[1].ref,packet+':response');refs.set(second.items[1].ref,packet);
  const ref=(x:string)=>{const v=refs.get(x);assert.ok(v);return v;};
  const remap=(x:any)=>({ref:ref(x.ref),view:'detail',...(x.version!==undefined?{version:x.version}:{}),...(x.offset!==undefined?{offset:x.offset}:{})});
  const names=new Map<string,string>();
  const tools=a.tools.map(({function:t}:any,i:number)=>{
    const name=['context_get','context_search','http_request'].includes(t.name)?t.name:'catalog_slot_'+i;
    names.set(t.name,name);
    if(name==='context_get'){
      assert.equal(i,6);assert.equal(hash(json(t)),'817cec67ea9991c0d1c00c7d58f5090f61c9cd445a57f11c81233bdd3b77f3d4');
      return {type:'function',function:t};
    }
    const description=sized(t.description.length,name==='http_request'?'读取本地图书馆样本，按 url 返回预览和 traffic_id。':
      name==='context_search'?'检索馆藏上下文记录。':'图书馆辅助登记工具 '+i+'。','用于馆藏目录条目和归档信息的登记、整理及核对。The catalog contains printed editions and their indexes. ');
    return {type:'function',function:{description,name,parameters:sanitizeSchema(t.parameters)}};
  });
  const initial=upstream.map((x:any,i:number)=>({ref:ref(x.ref),version:0,summary:['原始登记表及页码','同批图册记录'][i]}));
  const evidence=JSON.parse(history[4].content[0].text.split('\n')[1]).asset_evidence.items.map((x:any,i:number)=>{
    assert.equal(x.version,0);
    const name=refs.get(x.ref)??'node:'+(base+30+i);
    return {ref:name,version:0,writeback:{version:1},summary:sized(json(x).length-100,catalog.slice(i*350,(i+1)*350))};
  });
  const mission='核对新版图册的封面扫描件与馆藏台账。先读两份上游目录，查清图册预览信息，随后取 '+(base+2)+' 现有登记详情和本批首份空白预览对应的响应原文，一并核对来源。其他三份预览用于对照。';
  const n=(i:number)=>history[i].content[0].text.length;
  const users:Record<number,string>={
    1:sized(n(1),'【操作约束】只处理虚构图书馆目录及归档样本。'),
    2:'【当前意图】\n'+json({intent_id:base+3,summary:'核对图册及交接档案',contract:{version:1,objective:sized(490,'核对既有目录及图册的登记表。'),acceptance:mission,out_of_scope:'仅限离线目录',basis:sized(510)},anchor_asset_ids:[91],anchor_assets_total:1}),
    3:json({cwd:'/library/fixture',platform:'linux'}),
    4:'【意图相关上下文摘要（完整节点按引用查询）】\n'+json({intent_id:base+3,asset_evidence:{items:evidence,detail_tool:'context_get'},asset_context_guidance:sized(1960,'虚构图书目录。'),private_observations:[],upstream:initial,more_parents:false,related_directions:[],own_findings:{},graph_access:{search:'context_search',detail:'context_get'}})+'\n\n【锚定资产索引】\n'+json({items:[{id:91,name:'图册'}],total:1})+'\n\n开始执行你的意图 #'+(base+3),
    5:'',8:'',12:'【宿主状态更新】\n'+json({kind:'snapshot',version:1,state:{summary:'目录与图册原始预览核对中',items:[]}}),
  };
  for(const i of [5,8]){
    const pending=JSON.parse(history[i].content[0].text.split('\n')[3]);
    const items=pending.items.map((x:any)=>{
      const read=x.read.args.items[0];
      assert.equal(read.version,0);
      return {ref:ref(x.ref),priority:x.priority,reason:'目录校对',version:0,
        ...(x.intent_id?{expected_version:0,intent_id:base+3}:{}),
        read:{tool:'context_get',args:{items:[{...remap(read),...(read.field===''?{field:''}:{})}]}}};
    });
    users[i]='【宿主状态更新】\n{"stopped_acceptance":[]}\n【优先恢复项，有界】\n'+json({total:2,items,lookup:'context_get'});
  }
  const ids=new Map<string,string>();
  const urls=['index','cover','contents','preface','appendix'];
  const plans:Record<number,string>={6:'先取两份上游登记表。',9:'第一份目录未完，接着读取，并取图册预览索引。',13:'索引列出四份图册预览，依次查看封面、目录、前言、附录。之后需对照登记表。',18:'本批封面预览为空，需要对照交接记录及封面响应原文。'};
  let seq=0;
  const messages=history.slice(0,21).map((m:any,i:number)=>{
    if(m.role==='system'){
      const example='context_get(items=[{ref:"traffic:<id>:request"},{ref:"traffic:<id>:response"}])';
      assert.ok(m.content.includes(example));
      return {role:'system',content:sized(m.content.length,'你是图书馆的目录核对助理。根据当前意图和工具回执继续未完成的核对。所有数据均为离线虚构样本。归档原文用 '+example+' 核实。\n'+catalog.slice(0,2350))};
    }
    if(m.role==='user')return {role:'user',content:[{type:'text',text:sized(n(i),users[i])}]};
    if(m.role==='assistant')return {role:'assistant',content:null,reasoning_content:plans[i],tool_calls:m.tool_calls.map((call:any,j:number)=>{
      const id='call_local_'+i+'_'+j;ids.set(call.id,id);
      const name=names.get(call.function.name);assert.ok(name==='context_get'||name==='http_request');
      const p=JSON.parse(call.function.arguments);
      if(i===18||i===20)assert.deepEqual(p,i===18?first:second);
      const args=name==='context_get'?{items:p.items.map(remap),max_chars:p.max_chars}:{url:'https://archive.invalid/'+urls[seq++]};
      return {id,type:'function',function:{name,arguments:json(args)}};
    })};
    assert.equal(m.role,'tool');
    const d=JSON.parse(m.content),tool_call_id=ids.get(m.tool_call_id);assert.ok(tool_call_id);
    const out=(data:any)=>({role:'tool',tool_call_id,content:json(data)});
    if(i===19){
      assert.equal(d.items[0].error_code,'READ_VERSION_CHANGED');assert.equal(d.items[0].current_version,3);
      assert.ok(d.items[1].binary&&d.items[1].ref===first.items[1].ref);
      return out({error_code:'PARTIAL',succeeded:1,failed:1,items:[{ref:ref(target),view:'detail',index:0,error:'请求版本 0 与当前版本 3 不一致',error_code:'READ_VERSION_CHANGED',read_options:[{ref:ref(target),view:'detail',version:3,field:'',offset:0}],current_version:3},
        {content:Buffer.alloc(683,seed).toString('base64'),offset:0,total:683,next_offset:null,truncated:false,binary:true,encoding:'base64',ref:packet+':response',view:'detail',offset_unit:'byte'}],error:'第 1 项版本冲突，另一项已读取。'});
    }
    if(d.items)return out({items:d.items.map((x:any)=>{
      const source=ref(x.ref),coord={ref:source,view:'detail',field:'',version:0,unit:'unicode_codepoints',format:'json'};
      const page={ref:source,view:'detail',version:0,field:'',offset:0};
      return {...page,content:sized(x.content.length,'登记表 '+source+catalog.slice(0,350)),total_chars:x.total_chars,next_offset:x.next_offset,
        read_receipt:{version:1,coordinate:coord,source_hash:hash(source),start:x.read_receipt.start,end:x.read_receipt.end,total:x.total_chars},
        ...(x.next_item?{next_item:{...page,offset:x.next_offset},read_options:x.read_options.map((_:unknown,k:number)=>({...page,field:k?'/field'+k:''}))}:{})};
    })});
    return out({status:200,traffic_id:uuid(i),redirect_traffic_ids:[],body:sized(d.body.length,i===11?'封面、目录、前言、附录归档索引。':'图册预览。'),
      preview_available:!!d.body.length,preview_truncated:false,total_bytes:d.total_bytes,truncated:false,stored_body_truncated:false,request_state:'complete',response_state:'complete'});
  });
  assert.equal(JSON.parse(history[21].content).items[1].error_code,'READ_SELECTION_REQUIRED');
  const original=[18,20].map(i=>JSON.parse(messages[i].tool_calls[0].function.arguments));
  for(const args of original)validateToolArguments(tools[6].function,{id:'check',type:'toolCall',name:'context_get',arguments:args});
  return {tools,messages:messages.slice(0,20),original,target:ref(target),packet};
}
