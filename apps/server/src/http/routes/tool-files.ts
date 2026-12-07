import {readdir,stat,access} from 'node:fs/promises';
import {constants} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {FastifyInstance} from 'fastify';

/** Operator-only via the app's /api authentication hook. Lists names, never file contents. */
export function registerToolFileRoutes(app:FastifyInstance) {
  app.get('/api/tools/custom/files',async(req,reply)=>{
    const q=req.query as Record<string,unknown>;
    const requestedPath=typeof q.directory==='string'&&q.directory?q.directory:os.homedir();
    const offset=Number(q.offset??0);
    if(!path.isAbsolute(requestedPath)||requestedPath.includes('\0')||!Number.isSafeInteger(offset)||offset<0)
      return reply.code(400).send({error:'目录或文件必须是绝对路径，offset 必须是非负整数'});
    try {
      const resolvedPath=path.normalize(requestedPath);
      const info=await stat(resolvedPath);
      if(!info.isDirectory()&&!info.isFile())throw new Error('Unsupported file type');
      await access(resolvedPath,info.isDirectory()?constants.R_OK|constants.X_OK:constants.R_OK);
      const directory=info.isFile()?path.dirname(resolvedPath):resolvedPath;
      // Keep pagination stable; the selected file is returned separately even beyond page one.
      const selected_file=info.isFile()?{name:path.basename(resolvedPath),path:resolvedPath,kind:'file' as const}:null;
      const entries=(await readdir(directory,{withFileTypes:true}))
        .sort((a,b)=>Number(b.isDirectory())-Number(a.isDirectory())||a.name.localeCompare(b.name));
      const items=await Promise.all(entries.slice(offset,offset+200).map(async entry=>{
        const file=path.join(directory,entry.name);
        try {
          const info=entry.isSymbolicLink()?await stat(file):entry;
          if(!info.isDirectory()&&!info.isFile())return null;
          await access(file,info.isDirectory()?constants.R_OK|constants.X_OK:constants.R_OK);
          return {name:entry.name,path:file,kind:info.isDirectory()?'directory' as const:'file' as const};
        }catch{return null;}
      }));
      const parent=path.dirname(directory);
      return {directory,parent:parent===directory?null:parent,home:os.homedir(),selected_file,
        entries:items.filter(item=>item!==null),next_offset:offset+200<entries.length?offset+200:null};
    }catch{return reply.code(400).send({error:'无法读取此路径，请检查文件或目录是否存在及访问权限'});}
  });
}
