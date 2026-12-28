import {createHash,randomUUID} from 'node:crypto';
import {mkdir,writeFile,rename,rm,stat} from 'node:fs/promises';
import {BLOB_BLOCK,compressBlob,readBlobFile} from './blob-storage.js';
import path from 'node:path';
import type {Database} from '../db/index.js';
const roots=new WeakMap<object,string>();
const blobPath=(hash:string)=>`${hash.slice(0,2)}/${hash}`;
function blobFile(db:Database,hash:string,stored:unknown,compressed:boolean){
 const root=roots.get(db.pool);
 if(!root||!/^[a-f0-9]{64}$/.test(hash))throw new Error('证据存储未配置');
 const relative=blobPath(hash)+(compressed?'.gz':'');
 if(typeof stored!=='string'||stored.replaceAll('\\','/')!==relative)throw new Error('无效证据路径');
 return path.join(root,relative);
}
export function configureEvidenceStore(db:Database,dataDir:string){roots.set(db.pool,path.resolve(dataDir,'evidence'));}
export async function putBlob(db:Database,bytes:Buffer,expectedHash?:string){
 const hash=createHash('sha256').update(bytes).digest('hex'),root=roots.get(db.pool);
 if(expectedHash!==undefined&&hash!==expectedHash)throw new Error('文件写入校验失败');
 if(!root){await db.query('INSERT INTO evidence_blobs(hash,bytes) VALUES($1,$2) ON CONFLICT DO NOTHING',[hash,bytes]);return hash;}
 return db.transaction(async tx=>{
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4818))',[hash]);
  const previous=(await tx.query('SELECT file_path,bytes IS NOT NULL inline_data,gzip_ends FROM evidence_blobs WHERE hash=$1',[hash])).rows[0];
  if(previous){
   if(previous.inline_data)return hash;
   const ends=previous.gzip_ends as number[]|null;
   const file=blobFile(tx,hash,previous.file_path,!!ends);
   try{if((await stat(file)).size===(ends?.at(-1)??bytes.length))return hash;}
   catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
  const packed=await compressBlob(bytes);
  const relative=blobPath(hash)+(packed?'.gz':''),filename=path.join(root,relative),temporary=filename+'.'+randomUUID();
  await mkdir(path.dirname(filename),{recursive:true});
  try{
   await writeFile(temporary,packed?.blocks??bytes,{flag:'wx',mode:0o600});
   // The per-hash lock also serializes repair of a missing file or a file left
   // behind by a rolled-back transaction. Publish matching bytes and offsets.
   await rename(temporary,filename);
   await tx.query(`INSERT INTO evidence_blobs(hash,bytes,file_path,size,gzip_ends) VALUES($1,NULL,$2,$3,$4)
      ON CONFLICT(hash) DO UPDATE SET file_path=excluded.file_path,size=excluded.size,gzip_ends=excluded.gzip_ends`,
      [hash,relative,bytes.length,packed?.ends??null]);
  }catch(error){await rm(temporary,{force:true});throw error;}
  return hash;
 });
}

/** Called after a failed upload transaction; the per-hash lock protects a
 * concurrent upload that may be committing the same content. */
export async function cleanupOrphanBlobs(db:Database,hashes:Iterable<string>){
 const root=roots.get(db.pool);if(!root)return;
 for(const hash of hashes){if(!/^[a-f0-9]{64}$/.test(hash))continue;
  await db.transaction(async tx=>{
   await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4818))',[hash]);
   if(!(await tx.query('SELECT hash FROM evidence_blobs WHERE hash=$1',[hash])).rowCount)for(const suffix of ['','.gz'])await rm(path.join(root,blobPath(hash)+suffix),{force:true});
  });
 }
}
export async function readBlob(db:Database,hash:string){
 const row=(await db.query('SELECT bytes,file_path,size,gzip_ends FROM evidence_blobs WHERE hash=$1',[hash])).rows[0];
 if(!row)throw Object.assign(new Error('证据正文不存在'),{statusCode:404});
 if(row.bytes!==null)return row.bytes as Buffer;
 const ends=row.gzip_ends as number[]|null;
 const file=blobFile(db,hash,row.file_path,!!ends);
 const total=row.size==null&&!ends?(await stat(file)).size:Number(row.size);
 const bytes=await readBlobFile(file,total,ends,0,total);
 if(createHash('sha256').update(bytes).digest('hex')!==hash)throw new Error('证据文件校验失败');
 return bytes;
}

/** Bounded read for evidence pagination; immutable hashes keep cursors stable. */
export async function readBlobRange(db:Database,hash:string,offset:number,limit:number){
 const row=(await db.query('SELECT file_path,gzip_ends,COALESCE(octet_length(bytes),size) AS total,substring(bytes FROM $2::int+1 FOR $3::int) AS part FROM evidence_blobs WHERE hash=$1',[hash,offset,limit])).rows[0];
 if(!row)throw Object.assign(new Error('证据正文不存在'),{statusCode:404});
 if(row.part!==null)return {bytes:row.part as Buffer,total:Number(row.total),start:Math.min(offset,Number(row.total))};
 const ends=row.gzip_ends as number[]|null;
 const file=blobFile(db,hash,row.file_path,!!ends);
 const total=row.total==null&&!ends?(await stat(file)).size:Number(row.total),start=Math.min(offset,total);
 const bytes=await readBlobFile(file,total,ends,start,limit);
 return {bytes,total,start};
}
/** Search decoded text in bounded windows, including UTF-8 and query boundaries. */
export async function blobContains(db:Database,hash:string,query:string,signal?:AbortSignal){
 const needle=query.toLowerCase(),decoder=new TextDecoder();let offset=0,tail='';
 for(;;){
  signal?.throwIfAborted();
  const page=await readBlobRange(db,hash,offset,BLOB_BLOCK),next=page.start+page.bytes.length;
  const text=tail+decoder.decode(page.bytes,{stream:next<page.total}).toLowerCase();
  if(text.includes(needle))return true;if(next>=page.total||next<=offset)return false;
  tail=needle.length>1?text.slice(1-needle.length):'';offset=next;
 }
}
