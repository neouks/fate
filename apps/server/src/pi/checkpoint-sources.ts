import {createHash} from 'node:crypto';
import {open,stat} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import type {CompactionEntry,SessionEntry,SessionManager} from '@earendil-works/pi-coding-agent';
import {plannerHistoryLines,readPlannerBytes} from '../db/planner-history.js';

const sha=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
type Source={ref:string;kind:string;offset:number;bytes:number;sha256:string};
type Manifest={version:1;sessionId:string;originals:Source[];previous?:Source;kept:Source;digest:string};

function check(ok:unknown,reason:string):asserts ok {
  if(!ok)throw new Error('压缩原文校验失败，'+reason);
}
function source(entry:SessionEntry,offset:number,raw:Buffer):Source {
  return {ref:'session:'+entry.id,kind:entry.type==='message'?entry.message.role:entry.type,
    offset,bytes:raw.length,sha256:sha(raw)};
}
function digest(summary:string,data:Omit<Manifest,'digest'>){
  return sha(JSON.stringify([summary,data]));
}
function manifest(entry:CompactionEntry,sessionId:string){
  const data=(entry.details as {archive?:Manifest}|undefined)?.archive;
  if(data===undefined)return;
  check(data?.version===1&&data.sessionId===sessionId&&Array.isArray(data.originals)&&data.originals.length,
    '检查点清单无效或归属不符');
  const {digest:stored,...contents}=data;
  check(data.kept?.ref==='session:'+entry.firstKeptEntryId&&stored===digest(entry.summary,contents),
    '摘要、保留边界或原文引用已变化');
  return data;
}

// Active projections reparent retained entries. All other persisted fields must match.
function comparable(entry:SessionEntry,projected:boolean){
  return JSON.stringify(projected?{...entry,parentId:null}:entry);
}
async function scan(file:string,offset:number,visit:(entry:SessionEntry,ref:Source,sessionId:string)=>void,signal?:AbortSignal){
  const handle=await open(file,'r');
  try{
    const info=await handle.stat({bigint:true}),end=Number(info.size);
    check(Number.isSafeInteger(offset)&&offset>=0&&offset<end,'原文位置无效');
    check((await readPlannerBytes(handle,end-1,1))[0]===10,'归档尾部未写完整');
    let id='',start=0;
    for await(const line of plannerHistoryLines(handle,0,end)){
      if(!line.raw.toString().trim())continue;
      const header=JSON.parse(line.raw.toString());
      check(header.type==='session'&&header.version===3&&typeof header.id==='string'&&header.id,'会话头部无效');
      id=header.id;start=line.end;break;
    }
    check(id&&(!offset||offset>=start),'原文起点无效');
    for await(const line of plannerHistoryLines(handle,offset||start,end)){
      signal?.throwIfAborted();
      const text=line.raw.toString();
      if(!text.trim())continue;
      const entry=JSON.parse(text) as SessionEntry;
      check(typeof entry?.id==='string'&&entry.id&&String(entry.type)!=='session','原文缺少标识或包含其他会话');
      visit(entry,source(entry,line.offset,line.raw),id);
    }
    const current=await stat(file,{bigint:true});
    check(current.dev===info.dev&&current.ino===info.ino&&current.size===info.size&&current.mtimeNs===info.mtimeNs,
      '校验期间会话已变化');
  }catch(error){
    if(error instanceof SyntaxError)throw new Error('压缩原文校验失败，归档格式无效');
    throw error;
  }finally{await handle.close();}
}

/** Bind the actual PI projection before generation. Never ask the model to copy identifiers. */
export function checkpointVerifier(manager:SessionManager,firstKept:string,file:string,flush:(()=>Promise<void>)|undefined,signal:AbortSignal){
  const sessionId=manager.getSessionId(),leaf=manager.getLeafId(),active=manager.getSessionFile();
  const entries=manager.buildSessionProjection().entries;
  const cut=entries.findIndex(e=>e.sourceEntry.id===firstKept);
  const previous=entries[0]?.sourceEntry.type==='compaction'?entries[0].sourceEntry:undefined;
  const originals=entries.slice(0,cut).filter(e=>e.sourceEntry.type!=='compaction'&&
    e.messages.some(m=>m.role!=='system')).map(e=>e.sourceEntry);
  const kept=entries[cut]?.sourceEntry;
  return async (summary:string,boundary:string)=>{
    signal.throwIfAborted();
    check(summary.trim()&&boundary===firstKept&&kept&&originals.length,'摘要为空或原文范围无效');
    await flush?.();
    // A prior checkpoint is itself a source, not a copy of its whole manifest.
    // Its retained boundary lets subsequent checks read only the active suffix.
    const prior=previous&&manifest(previous,sessionId);
    const expected=[...originals,kept,...(previous?[previous]:[])];
    const wanted=new Map(expected.map(e=>[e.id,e]));
    const found=new Map<string,Source>();
    check(wanted.size===expected.length,'原文引用重复');
    let boundarySeen=!prior;
    await scan(file,prior?.kept.offset??0,(entry,ref,id)=>{
      check(id===sessionId,'原文属于其他会话');
      if(!boundarySeen){
        check(isDeepStrictEqual(ref,prior?.kept),'前次保留边界已变化');
        boundarySeen=true;
      }
      const target=wanted.get(entry.id);
      if(!target)return;
      check(!found.has(entry.id)&&comparable(entry,active!==file)===comparable(target,active!==file),
        '原文重复或内容不一致 '+ref.ref);
      found.set(entry.id,ref);
    },signal);
    for(const e of expected)check(found.has(e.id),'缺少原文 session:'+e.id);
    check(manager.getSessionId()===sessionId&&manager.getSessionFile()===active&&manager.getLeafId()===leaf,
      '摘要生成期间会话分支已变化');
    const data:Omit<Manifest,'digest'>={version:1,sessionId,originals:originals.map(e=>found.get(e.id)!),
      ...(previous?{previous:found.get(previous.id)!}:{}),kept:found.get(firstKept)!};
    return {archive:{...data,digest:digest(summary,data)}};
  };
}

/** Offline audit. Only coordinates and hashes leave the reader, never message bodies. */
export async function auditCheckpoints(file:string){
  const records=new Map<string,Source>();
  const parents=new Map<string,string|null>();
  const checkpoints:{ref:string;archive?:Manifest}[]=[];
  await scan(file,0,(entry,ref,sessionId)=>{
    check(!records.has(ref.ref),'记录标识重复 '+ref.ref);
    if(entry.type==='compaction'){
      const archive=manifest(entry,sessionId);
      if(archive){
        const refs=[...archive.originals,archive.kept,...(archive.previous?[archive.previous]:[])];
        const ids=new Set<string>();
        for(const item of refs){
          check(item&&typeof item.ref==='string'&&!ids.has(item.ref)&&isDeepStrictEqual(records.get(item.ref),item),
            '引用失效或原文已变化 '+item?.ref);
          ids.add(item.ref);
        }
        // Existence alone cannot prove provenance. A detached branch can
        // contain valid records and hashes but no longer lead to this checkpoint.
        let parent=entry.parentId?'session:'+entry.parentId:null;
        while(parent&&ids.size){
          ids.delete(parent);
          parent=parents.get(parent)??null;
        }
        check(!ids.size,'检查点引用不在当前会话分支 '+ref.ref);
      }
      checkpoints.push({ref:ref.ref,archive});
    }
    records.set(ref.ref,ref);
    const parent=entry.parentId?'session:'+entry.parentId:null;
    check(!parent||parents.has(parent),'父记录不存在 '+ref.ref);
    parents.set(ref.ref,parent);
  });
  return checkpoints;
}
