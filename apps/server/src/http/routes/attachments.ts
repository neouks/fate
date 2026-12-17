import {putBlob,cleanupOrphanBlobs} from '../../evidence/blobs.js';
import type {FastifyInstance} from 'fastify';
import {createWriteStream} from 'node:fs';
import {mkdir,readFile,rm} from 'node:fs/promises';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
export function registerAttachmentRoutes(app:FastifyInstance){
 app.post('/api/chat/upload',async req=>{
  const q=req.query as {scope:string;id:string};let task:number|null=null,conversation:number|null=null;
  if(q.scope==='task'){task=Number(q.id);if(!await app.db.tasks().getTask(task))throw Object.assign(new Error('task not found'),{statusCode:404});}
  else if(q.scope==='session'){conversation=Number(q.id);await app.engine.conversations.assertWritable(conversation);if(!(await app.db.query('SELECT id FROM conversations WHERE id=$1',[conversation])).rowCount)throw Object.assign(new Error('conversation not found'),{statusCode:404});}
  else if(q.scope!=='staging')throw Object.assign(new Error('无效上传 scope'),{statusCode:400});
  const attachments:unknown[]=[],created:string[]=[],hashes=new Set<string>();
  try{
   // Stream to the final artifact copy first. Retain only metadata for a
   // multipart batch, and never wait on the client in a DB transaction.
   const parts:Array<{id:string;relative:string;size:number;name:string;mime:string;hash:string}>=[];
   for await(const part of req.files({limits:{files:8,fileSize:10*1024*1024}})){
    const provided=path.basename(part.filename).replace(/[\x00-\x1f]/g,'_');
    const name=provided&&provided!=='.'&&provided!=='..'?provided:'file';
    const id=randomUUID(),relative=`artifacts/${id}/${name}`,artifactDir=path.join(app.dataDir,'artifacts',id);
    await mkdir(artifactDir,{recursive:true,mode:0o700});created.push(artifactDir);
    const digest=createHash('sha256');
    let size=0;
    await pipeline(part.file,new Transform({transform(chunk:Buffer,_encoding,done){
     size+=chunk.length;digest.update(chunk);done(null,chunk);
    }}),createWriteStream(path.join(artifactDir,name),{flags:'wx',mode:0o600}));
    if(part.file.truncated)throw new app.multipartErrors.RequestFileTooLargeError();
    parts.push({id,relative,size,name,mime:part.mimetype,hash:digest.digest('hex')});
   }
   await app.db.transaction(async db=>{
    // Acquire deduplication locks in a stable order across concurrent uploads.
    for(const part of [...parts].sort((a,b)=>a.hash.localeCompare(b.hash))){
     if(hashes.has(part.hash))continue;
     const bytes=await readFile(path.join(app.dataDir,part.relative));
     if(bytes.length!==part.size)throw new Error('附件写入校验失败');
     hashes.add(part.hash);await putBlob(db,bytes,part.hash);
    }
    for(const {id,relative,name,mime,size,hash} of parts){
     await db.query(`INSERT INTO chat_artifacts(id,task_id,conversation_id,name,path,mime,size,sha256) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[id,task,conversation,name,relative,mime,size,hash]);
     attachments.push({name,path:relative,size});
    }
   });
  }catch(error){await Promise.all(created.map(dir=>rm(dir,{recursive:true,force:true})));await cleanupOrphanBlobs(app.db,hashes);throw error;}
  return {attachments};
 });
 app.get('/api/tasks/:id/attachments',async req=>({attachments:(await app.db.query('SELECT name,path,size,mime,sha256 FROM chat_artifacts WHERE task_id=$1 ORDER BY created_at',[Number((req.params as {id:string}).id)])).rows}));
}
