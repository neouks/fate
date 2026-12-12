import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {existsSync,mkdirSync,realpathSync,lstatSync,readlinkSync,renameSync,rmSync} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
const require=createRequire(import.meta.url);
const requested=path.resolve(process.env.FATE_BUILD_DIR??process.env.SERIES_BUILD_DIR??'dist');
let target=requested;
try {target=lstatSync(requested).isSymbolicLink()?path.resolve(path.dirname(requested),readlinkSync(requested)):requested;}catch(error){if(error.code!=='ENOENT')throw error;}
if(existsSync(target))target=realpathSync(target);
const stage=target+'.building-'+randomUUID();
const backup=target+'.previous-build';
const run=(file,args=[],env={})=>{
 const result=spawnSync(process.execPath,[file,...args],{stdio:'inherit',env:{...process.env,...env}});
 if(result.error)throw result.error;
 if(result.status!==0)throw new Error(`后端构建失败：${path.basename(file)} (${result.signal??result.status})`);
};
try{
 // Recover a prior interrupted directory swap before starting another build.
 if(existsSync(backup)){rmSync(target,{recursive:true,force:true});renameSync(backup,target);}
 mkdirSync(stage,{recursive:true});
 run('scripts/prepare-pty.mjs');
 run(require.resolve('typescript/bin/tsc'),['-p','tsconfig.json','--outDir',stage,'--noEmitOnError']);
 run('scripts/check-release.mjs',[],{FATE_BUILD_DIR:stage});
 run('scripts/copy-assets.mjs',[],{FATE_BUILD_DIR:stage});
 run('scripts/check-artifact.mjs',[],{FATE_BUILD_DIR:stage});
 for(const file of ['index.js','db/sql/schema.sql','db/defaults/dictionaries.json','pi/mcp-fetch-proxy.mjs','search/web-access-worker.mjs'])
  if(!existsSync(path.join(stage,file)))throw new Error('后端构建缺少文件：'+file);
 let moved=false;
 try{
  if(existsSync(target)){renameSync(target,backup);moved=true;}
  renameSync(stage,target);
 }catch(error){if(moved&&!existsSync(target))renameSync(backup,target);throw error;}
 rmSync(backup,{recursive:true,force:true});
}catch(error){console.error(error.message);process.exitCode=1;}
finally{rmSync(stage,{recursive:true,force:true});}
