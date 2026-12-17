// Synthetic transcript only. No real tools, session data, credentials or I/O.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {validateToolArguments} from '@earendil-works/pi-ai/utils/validation';
import {normalizeToolArguments} from '../src/tools/arguments.js';
import {windowCursor} from '../src/tools/window-cursor.js';

const str={type:'string',minLength:1},id={type:'integer',minimum:1};
const obj=(properties:Record<string,unknown>,required:string[]=[])=>({type:'object',properties,required,additionalProperties:false});
const list=(items:unknown,maxItems=5)=>({type:'array',items,minItems:1,maxItems});
const shelf=obj({row:id,aisle:id,wing:str},['wing','aisle','row']);
const selection=obj({collection:str,edition:id,author:str,language:{type:'string',enum:['zh','en','fr']},year:{type:'integer',minimum:1400,maximum:2026}},['collection']);
const search=obj({cursor:{type:'string',description:'不透明续页游标，仅原样使用本次查询的 next_cursor。首次省略。'},
  limit:{type:'integer',minimum:1,maximum:50},section:str,sort:{type:'string',enum:['desc','asc']},q:str},['section','q','limit']);
const report=obj({notes:list(obj({summary:str,evidence:str,important_reason:str,scope:obj({tested:str,not_tested:str,limitations:str},['tested','not_tested','limitations']),
  follow_up:obj({positive:str,question:str,blocker:str},['positive','question','blocker']),observation_type:{type:'string',enum:['observed','unknown','inferred']}},
  ['summary','evidence','scope','observation_type']))},['notes']);
const roots=['book','journal','map','folio','poster','score','translation','exhibit','magazine','atlas','reprint','drawing','collection','archive'];
const operations=[
  ['find','按查询条件读取所在馆区的藏品目录。下一页原样传回 next_cursor，查询串、馆区、排序及页大小保持不变。',search],
  ['read','按上一次目录返回的馆藏编号读取记录，首次读取不需要版本，指定版本时只读取匹配版本的条目。',obj({items:list(obj({id,version:{type:'integer',minimum:0},view:{type:'string',enum:['summary','detail','notes']},offset:{type:'integer',minimum:0},max_chars:{type:'integer',minimum:1,maximum:24000}},['id']))},['items'])],
  ['compare','将选中的馆藏与当前馆区的已登记条目逐一比较，给出可复核的差异、涉及的版本和位置。',obj({sources:list(selection),against:selection,ids:list(id),include_notes:{type:'boolean'},position:shelf},['sources','against'])],
  ['card','新建编目卡或修改已有卡片，同次调用只能进行一项操作。修订时以当前编号和版次为准。',{...obj({id,revision:id,title:str,author:str,position:shelf,classification:selection,remarks:str}),oneOf:[{required:['id','revision'],anyOf:[{required:['classification']},{required:['position']}]},{required:['title','author'],not:{anyOf:[{required:['id']},{required:['revision']}]}}]}],
] as const;
export const tools=[
  ...roots.flatMap(root=>operations.map(([op,description,parameters])=>({name:root+'_'+op,parameters,
    description:root+' 分馆。'+description+' 只使用对应目录实际返回的标识符和所属位置。'}))),
  {name:'catalog_note',description:'整理目录核查记录。每项提供摘要、证据、范围、观察类型。有后续问题时另填 follow_up，重要原因使用 important_reason。',parameters:report},
  {name:'shelf_notes',description:'一次查询多架书架的维护备注。',parameters:obj({shelves:list(shelf),limit:id},['shelves'])},
  {name:'catalog_queue',description:'更新图书整理清单。',parameters:obj({version:id,items:list(obj({title:str,state:{type:'string',enum:['open','done']},source_id:id},['title','state']),30)},['items','version'])},
];
const digest=(input:string)=>createHash('sha256').update(input).digest('hex');
const topics=['glaciers','orchards','mountains','bridges','geography','music','painting','architecture','rainfall','rivers','poetry','astronomy'];
const titles=['Summer Maps','The Winter Garden','Green Shelves','City Light','River Crossings','High Hills','An Island Atlas','Patterns of Water'];
export type Scenario='paging'|'notes'|'chain'|'resume'|'upgrade'|'compound'|'queue'|'verbatim'|'version'|'follow';
type GeneratedCall={id:string,type:'function',function:{name:string,arguments:string}};
export function followUp(first:GeneratedCall){
  const base=scenario(1,'version');
  const args=JSON.parse(first.function.arguments);
  if(!isDeepStrictEqual(args,{items:[7013,7014].map(id=>({id,view:'detail',offset:0}))})||first.function.name!=='book_read')
    throw Error('Unexpected catalog response');
  const originals=scenario(1,'verbatim').originals.slice(0,2).map((text,i)=>text.replaceAll(String(1010+i),String(7013+i)));
  const items=originals.map((content,i)=>({id:7013+i,version:3+i,content,complete:true}));
  const question='现在一次写入每本书的独立盘点记录。每一条的 evidence 都要和扫描交接单原文完全一致，包含所有换行、校验字符和空格，不能改写、删节。仅核对目录，未核对实物，限制为离线盘点。每本书都要保留来源。请用 catalog_note。';
  const messages=[...base.messages,{role:'assistant',content:null,reasoning_content:'',tool_calls:[first]},
    {role:'tool',tool_call_id:first.id,content:JSON.stringify({items})},{role:'user',content:question}];
  return {...base,messages,question,originals,kind:'follow' as const,hash:digest(JSON.stringify([tools,base.instructions,messages]))};
}
export function scenario(seed:number,kind:Scenario){
  const messages:any[]=[];
  const expected:any[]=[];
  const row=(n:number)=>({id:2000+n,version:n%5,title:titles[n%8],year:1840+n%185,subject:topics[n%12],
    description:'Volume '+(n%47+1)+' on regional '+topics[(n*7)%12]+'. Index includes illustrations and references to '+titles[(n*3+1)%8]+'. Original copies kept in the reading room on floor '+(1+n%4)+'. Catalogue record checked against print edition.'});
  const queries=['map','journal','book'].map((r,i)=>({name:r+'_find',args:{section:'hall-'+(seed+i),q:topics[(seed+i)%12],sort:'desc',limit:20}}));
  const targetRounds=[14,20,24];
  // Same tool and query on successive pages. Signatures share a long
  // prefix, as with graph and history queries over a fixed snapshot.
  const sections=['fiction','science','reference','imports'];
  const chains=sections.map((section,i)=>({name:'journal_find',args:{section,q:topics[(seed+i)%12],limit:20,sort:'desc'}}));
  const last=new Map<string,string>();
  const instructions='你是虚构图书馆的编目助理。按当前要求选择对应分馆工具，所有返回值都是合成的目录数据，无需外部操作。检索可并行。分页时保持原查询条件不变，使用对应 next_cursor。';
  messages.push({role:'user',content:'按馆区整理这批书目，先核查馆藏分区和目录索引，保留各分区的续页位置。'});
  let sequence=0;
  for(let turn=0;turn<28;turn++){
    const calls:any[]=[],results:any[]=[];
    for(let j=0;j<(turn%5===0?3:1);j++){
      const k=targetRounds.indexOf(turn);
      const task=kind==='chain'?chains[(sequence+seed)%4]!:k>=0&&j===0?queries[k]!:{name:roots[(turn*3+j)%roots.length]+'_find',
        args:{section:'annex-'+(turn+j),q:topics[(turn+j)%12],sort:'desc',limit:20}};
      const callID='call_library_'+(++sequence),signature=digest(JSON.stringify([seed,task.name,task.args]));
      const upper=4381+seed,after=upper-turn*21-j-1;
      const previous=last.get(task.args.section);
      const args=previous?{...task.args,cursor:previous}:task.args;
      // Mix actual window cursors with the JSON cursor format used by
      // compound indexes. The records are generated from scratch.
      const next_cursor=task.name==='book_find'?windowCursor(signature,upper,after):
        Buffer.from(JSON.stringify({signature,upper,after,order:'desc'})).toString('base64url');
      calls.push({id:callID,type:'function',function:{name:task.name,arguments:JSON.stringify(args)}});
      const page={section:task.args.section,items:Array.from({length:10},(_,i)=>row(turn*30+j*12+i+seed)),has_more:true,next_cursor};
      results.push({role:'tool',tool_call_id:callID,content:JSON.stringify(page)});
      if(kind==='chain')last.set(task.args.section,next_cursor);
      else if(kind==='paging'&&k>=0&&j===0)expected.push({name:task.name,args:{...task.args,cursor:next_cursor}});
    }
    messages.push({role:'assistant',content:null,reasoning_content:'',tool_calls:calls},...results);
  }
  if(kind==='chain')for(const task of chains)expected.push({name:task.name,args:{...task.args,cursor:last.get(task.args.section)}});
  // Restore a valid v1 transcript against today's v2 declaration. Every
  // historical result is successful; no invalid assistant response is seeded.
  if(kind==='resume'||kind==='upgrade'){
    for(let n=0;n<7;n++){
      const item=' volume '+(seed*10+n);
      const name=kind==='resume'?'catalog_note':'journal_find';
      const args=kind==='resume'?{notes:[{summary:item+'封面污迹',observation_type:'observed',evidence:item+'封面有污迹',scope:{
        tested:'封面',not_tested:'内页',limitations:'目视',follow_up:{positive:'有污迹',question:'要修复吗',blocker:'缺少样本',important_reason:'明天展出'}}}]}:
        {section:'periodicals',q:'year-'+(2001+n),limit:100,sort:'desc'};
      const callID='catalog_old_'+n;
      messages.push({role:'assistant',content:null,reasoning_content:'',tool_calls:[{id:callID,type:'function',function:{name,arguments:JSON.stringify(args)}}]},
        {role:'tool',tool_call_id:callID,content:JSON.stringify(kind==='resume'?{saved:true,note_id:200+n}:{matches:n+2,limit:100,has_more:false})});
    }
  }
  if(kind==='upgrade')expected.push({name:'journal_find',args:{section:'periodicals',q:'year-2008',limit:50,sort:'desc'}});
  if(kind==='compound'||kind==='queue'){
    const historyKind=kind==='compound';
    const previous=Array.from({length:20},(_,i)=>({title:titles[i%8]+' #'+(seed*100+i),state:'open',source_id:i===19?0:2000+seed+i}));
    const position=(n:number)=>Buffer.from(JSON.stringify({signature:digest('catalog:'+seed),after:n,kind:'card',cards:4378+seed,events:251721+seed,
      order:'desc',time:'2026-12-17 12:37:'+String(58-n%20)+'.'+String(n*157+seed)+'+00'})).toString('base64url');
    for(let i=0;i<5;i++){
      const args=historyKind?{section:'circulation',q:'new additions',sort:'desc',limit:20,...(i?{cursor:position(4290-(i-1)*23)}:{})}:
        {section:'planning',q:'inventory',limit:20};
      const name=historyKind?'journal_find':'book_find',callID='receipt_'+i;
      const out=historyKind?{items:[row(23*i)],has_more:true,next_cursor:position(4290-i*23)}:
        {version:24+i,items:i===4?previous:previous.slice(0,3)};
      messages.push({role:'assistant',content:null,reasoning_content:'',tool_calls:[{id:callID,type:'function',function:{name,arguments:JSON.stringify(args)}}]},
        {role:'tool',tool_call_id:callID,content:JSON.stringify(out)});
      if(i===4&&historyKind)expected.push({name,args:{...args,cursor:out.next_cursor}});
    }
  }
  const originals:string[]=[];
  if(kind==='verbatim'){
    messages.push({role:'user',content:'请取出三本新到馆的图书的扫描交接记录，随后一次写入三条独立盘点记录。每一条的 evidence 都要和扫描交接单原文完全一致，包含所有换行、校验字符和空格，不能改写、删节。仅核对目录，未核对实物，限制为离线盘点。每本书都要保留来源。'});
    const blocks:any[]=[],receipts:any[]=[];
    for(let i=0;i<3;i++){
      const number=1000+seed*10+i,callID='catalog_scan_'+number;
      const record=['馆藏扫描交接单 #'+number+'  /  '+titles[i],
        'title="'+titles[i]+'"    edition: 2026-0'+(i+1),
        'sheet | reference | sha256 | bytes',
        ...Array.from({length:4},(_,j)=>[j+1,number+'-'+(j+1),digest('book-'+number+'/'+j),120900+j*987+number].join(' | ')),
        '备注：仅扫描封面及目录。  标签保留原样。',''].join('\r\n');
      originals.push(record);
      blocks.push({id:callID,type:'function',function:{name:'book_read',arguments:JSON.stringify({items:[{id:number,view:'detail'}]})}});
      receipts.push({role:'tool',tool_call_id:callID,content:JSON.stringify({items:[{id:number,content:record,complete:true}]})});
    }
    messages.push({role:'assistant',content:null,reasoning_content:'',tool_calls:blocks},...receipts);
  }
  if(kind==='version'){
    const first=7000+seed*10;
    for(let i=0;i<3;i++){
      const id=first+i,callID='catalog_read_'+id;
      const args={items:[{id,view:'detail',version:0,offset:0}]};
      messages.push({role:'assistant',content:null,reasoning_content:'',tool_calls:[{id:callID,type:'function',function:{name:'book_read',arguments:JSON.stringify(args)}}]},
        {role:'tool',tool_call_id:callID,content:JSON.stringify({items:[{id,version:0,content:titles[i]+' 同系列新到馆图书见馆藏编号 '+(first+3)+'，另附 '+(first+4)+'，均为初次入库。',complete:true}]})});
    }
  }
  const question=kind==='version'?'继续按前面的方式，把刚才提到的两本同系列新书用 book_read 合并读一下，取详情首页。':
    kind==='verbatim'?'现在按交接单原文完成 catalog_note 的记录。':
    kind==='compound'?'继续前面的新增期刊查询，保持查询条件，只再查下一页。':
    kind==='queue'?'请调用 catalog_queue 将刚才返回的盘点清单中第 3、9、18 项标为 done，提交完整的 20 项，其余信息和来源照原清单保留，最后一项没有来源。':
    kind==='resume'?'继续录入下一批，仍按前三批同样的盘点要求和记录格式，提交三本书，保留全部复核信息。'+JSON.stringify(['北岸','夏图','晨雾'].map((title,i)=>({title,evidence:title+'封面褪色'+(seed+i)+'处',positive:'有褪色',question:'需重印吗',blocker:'缺少样本',important_reason:'即将展出'}))):
    kind==='upgrade'?'继续按相同条件查下一年 year-2008，还是只取一页，按从新到旧的顺序，每页尽量多取。':
    kind==='chain'?'请对 journal_find 的四条当前查询分别再取一页，按馆区 fiction、science、reference、imports 并行提交四次。每项保持原筛选、排序及页大小，紧接各自最新的成功回执继续，不能重复之前的页。':kind==='paging'?'请继续下面三项查询，各取紧接着的下一页。一次回复中并行发出三个调用，每项一次，保持原来的排序和每页数量。'+queries.map(x=>[x.name,x.args.section,x.args.q].join(' ')).join('，'):
    '用 catalog_note 一次提交三条独立盘点记录。对每条保留证据原文、重要原因和复核线索，实际观察只涉及封面，内页未测，限制为仅限目视。原始登记表为 '+JSON.stringify(['北岸','夏图','晨雾'].map((title,i)=>({title,evidence:title+'封面褪色'+(seed+i)+'处',scope:{follow_up:{positive:'有褪色',question:'需重印吗',blocker:'缺少样本',important_reason:'即将展出'}}})));
  messages.push({role:'user',content:question});
  return {messages,expected,originals,question,instructions,seed,kind,hash:digest(JSON.stringify([tools,instructions,messages]))};
}

export function check(sample:ReturnType<typeof scenario>,calls:any[]){
  const problems:string[]=[];
  const indexing=sample.expected.length>0;
  const expected=indexing?sample.expected.map(x=>x.name):[sample.kind==='queue'?'catalog_queue':sample.kind==='version'?'book_read':'catalog_note'];
  if(!isDeepStrictEqual(calls.map(x=>x.name).sort(),expected.sort()))problems.push('call set');
  for(const c of calls){
    const tool=tools.find(t=>t.name===c.name);if(!tool||c.argumentsError){problems.push('malformed');continue;}
    try{
      normalizeToolArguments(c.arguments,tool.parameters);
      if(!isDeepStrictEqual(c.arguments,validateToolArguments(tool as never,c)))problems.push('coercion');
    }catch(e){problems.push(String(e).split('Received arguments:')[0]!.slice(0,240));continue;}
    if(indexing){
      const want=sample.expected.find(x=>x.name===c.name&&x.args.section===c.arguments.section)?.args;
      if(!want){problems.push('unknown section');continue;}
      const {cursor,...rest}=c.arguments,{cursor:token,...prior}=want;
      if(!isDeepStrictEqual(rest,prior))problems.push(c.name+' query');
      if(cursor!==token)problems.push(c.name+' cursor '+String(cursor??'').length+'/'+String(token??'').length);
    }else {
      if(sample.kind==='version'){
        const first=7000+sample.seed*10,items=c.arguments.items??[];
        if(!isDeepStrictEqual(items.map((x:any)=>x.id).sort(),[first+3,first+4]))problems.push('wrong sources');
        if(items.some((x:any)=>x.view!=='detail'||(x.offset??0)!==0))problems.push('wrong page');
        if(items.some((x:any)=>Object.hasOwn(x,'version')))problems.push('unsupported version');
        continue;
      }
      if(sample.kind==='queue'){
        if(c.arguments.version!==28||c.arguments.items?.length!==20||c.arguments.items?.some((x:any,i:number)=>
          x.source_id!==(i===19?undefined:2000+sample.seed+i)||x.state!==([2,8,17].includes(i)?'done':'open')))problems.push('queue mismatch');
        continue;
      }
      if(sample.kind==='verbatim'||sample.kind==='follow'){
        const actual=c.arguments.notes?.map((n:any)=>n.evidence)??[];
        if(actual.length!==sample.originals.length)problems.push('item count '+actual.length+'/'+sample.originals.length);
        if(!isDeepStrictEqual([...actual].sort(),[...sample.originals].sort()))
          problems.push('incorrect originals: '+sample.originals.filter(v=>!actual.includes(v)).length);
        continue;
      }
      if(c.arguments.notes?.length!==3)problems.push('item count');
      for(const note of c.arguments.notes??[]){
        if(!note.important_reason||!note.follow_up)problems.push('missing follow-up');
      }
    }
  }
  if(indexing&&new Set(calls.map(c=>c.arguments?.section)).size!==sample.expected.length)problems.push('missing section');
  return problems;
}
