import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir,lstat,realpath,open,rename,rm,readFile} from 'node:fs/promises';
import path from 'node:path';
import type {PoolClient} from 'pg';
import type {ToolRunContext} from '../tools/context.js';

interface ExportManifest {
  version:1;job_id:string;created_at:string;file:'entries.jsonl';count:number;bytes:number;sha256:string;
  source_entries:number;dictionaries:{id:number;name:string;category:string|null;entry_count:number}[];
}
function ids(values:unknown):number[]{
  if(!Array.isArray(values)||!values.length||values.length>1000||values.some(v=>!Number.isSafeInteger(v)||v<1))
    throw new Error('dictionary_ids 必须为 1–1000 个有效字典 ID');
  return [...new Set(values as number[])];
}
async function directory(parent:string,name:string){
  const file=path.join(parent,name);await mkdir(file,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
  const info=await lstat(file);if(!info.isDirectory()||info.isSymbolicLink())throw new Error('字典工作目录不能是链接或特殊文件');return file;
}
async function root(ctx:ToolRunContext){
  if(!ctx.cwd||!path.isAbsolute(ctx.cwd))throw new Error('当前会话未提供工作目录，不能导出字典');
  return directory(await directory(await realpath(ctx.cwd),'outputs'),'dictionary-exports');
}
async function syncDirectory(dir:string){
  if(process.platform==='win32')return;
  const handle=await open(dir,'r');try{await handle.sync();}finally{await handle.close();}
}
function result(dir:string,m:ExportManifest){
  return {...m,path:path.join(dir,m.file),manifest:path.join(dir,'manifest.json'),complete_export:true,
    duplicates_removed:m.source_entries-m.count,format:'jsonl，每行一个原始内容字符串，不含条目 ID',
    test_coverage:'not_recorded',note:'仅证明字典已完整导出；不代表条目已被实际测试。'};
}
export async function dictionaryExportStatus(ctx:ToolRunContext,id:string){
  if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))throw new Error('无效 job_id');
  const dir=path.join(await root(ctx),id),info=await lstat(dir);
  if(!info.isDirectory()||info.isSymbolicLink())throw new Error('无效字典导出目录');
  const manifestFile=path.join(dir,'manifest.json'),manifestInfo=await lstat(manifestFile);
  if(!manifestInfo.isFile()||manifestInfo.isSymbolicLink()||manifestInfo.size>1024*1024)throw new Error('导出清单无效');
  const m=JSON.parse(await readFile(manifestFile,'utf8')) as ExportManifest;
  if(m.version!==1||m.job_id!==id||m.file!=='entries.jsonl'||!Number.isSafeInteger(m.count)||m.count<0||!Number.isSafeInteger(m.bytes)||m.bytes<0||
    !Number.isSafeInteger(m.source_entries)||m.source_entries<m.count||!Array.isArray(m.dictionaries))throw new Error('导出清单格式无效');
  const file=path.join(dir,m.file),fileInfo=await lstat(file);
  if(!fileInfo.isFile()||fileInfo.isSymbolicLink()||fileInfo.size!==m.bytes)throw new Error('导出文件已改变或不完整');
  const hash=createHash('sha256');let lines=0;
  for await(const chunk of createReadStream(file)){
    ctx.signal?.throwIfAborted();hash.update(chunk);for(const byte of chunk as Buffer)if(byte===10)lines++;
  }
  if(hash.digest('hex')!==m.sha256||lines!==m.count)throw new Error('导出文件内容或条目数校验失败');
  return result(dir,m);
}
export async function exportDictionaries(ctx:ToolRunContext,selectedIDs:unknown){
  const selected=ids(selectedIDs),parent=await root(ctx),jobID=randomUUID();
  const staging=path.join(parent,'.'+jobID),destination=path.join(parent,jobID);
  await mkdir(staging,{mode:0o700});let client:PoolClient|undefined;
  try{
    ctx.signal?.throwIfAborted();client=await ctx.db.pool.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout='30s'");
    const sources=(await client.query(`SELECT d.id,d.name,c.name AS category,
      (SELECT count(*)::int FROM dictionary_entries e WHERE e.dictionary_id=d.id) AS entry_count
      FROM dictionaries d LEFT JOIN dictionary_categories c ON c.id=d.category_id WHERE d.id=ANY($1::bigint[]) ORDER BY d.id`,[selected])).rows;
    if(sources.length!==selected.length)throw new Error('所选字典不存在或已删除，未生成不完整快照');
    const out=await open(path.join(staging,'entries.jsonl'),'wx',0o600),hash=createHash('sha256');let count=0,bytes=0;
    try{
      // One repeatable snapshot. The cursor keeps memory bounded even for large dictionaries.
      await client.query(`DECLARE dictionary_export NO SCROLL CURSOR FOR
        SELECT value FROM dictionary_entries WHERE dictionary_id=ANY($1::bigint[]) GROUP BY value ORDER BY min(id)`,[selected]);
      while(true){
        ctx.signal?.throwIfAborted();const rows=(await client.query('FETCH FORWARD 2048 FROM dictionary_export')).rows;
        if(!rows.length)break;
        const data=Buffer.from(rows.map(row=>JSON.stringify(String(row.value))+'\n').join(''));
        await out.writeFile(data);hash.update(data);bytes+=data.length;count+=rows.length;
        if(!Number.isSafeInteger(bytes)||!Number.isSafeInteger(count))throw new Error('字典快照超出可计数范围');
      }
      await client.query('CLOSE dictionary_export');await out.sync();
    }finally{await out.close();}
    await client.query('COMMIT');
    const manifest:ExportManifest={version:1,job_id:jobID,created_at:new Date().toISOString(),file:'entries.jsonl',count,bytes,sha256:hash.digest('hex'),
      source_entries:sources.reduce((n,r)=>n+Number(r.entry_count),0),
      dictionaries:sources.map(r=>({id:Number(r.id),name:String(r.name),category:r.category,entry_count:Number(r.entry_count)}))};
    const handle=await open(path.join(staging,'manifest.json'),'wx',0o600);
    try{await handle.writeFile(JSON.stringify(manifest,null,2)+'\n');await handle.sync();}finally{await handle.close();}
    await syncDirectory(staging);ctx.signal?.throwIfAborted();await rename(staging,destination);await syncDirectory(parent);
    return result(destination,manifest);
  }catch(error){await client?.query('ROLLBACK').catch(()=>{});await rm(staging,{recursive:true,force:true});throw error;}
  finally{client?.release();}
}
