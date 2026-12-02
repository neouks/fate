// Build the pinned upstream release; keep generated code out of the repository.
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {cp,mkdir,readFile,writeFile,rename,rm,stat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const here=path.dirname(fileURLToPath(import.meta.url));
const root=path.resolve(here,'../..');
const cache=path.join(root,'.cache/pi-web');
const source=path.join(cache,'source');
const output=path.join(root,'apps/server/pi-web');
const revision='ef517d7c86c6f2fbc66a901d6ff2f2215f905116';
const digest='442d2408bba9acf46d0611523b507887ec9790ee180beb982ec474306da1e564';
const require=createRequire(path.join(root,'apps/server/package.json'));
const fingerprint=createHash('sha256').update(await readFile(fileURLToPath(import.meta.url))).update(await readFile(path.join(here,'mount.mjs'))).digest('hex');
const stamp=JSON.stringify({version:'0.20.0',pi:'1.7.0',revision,fingerprint,platform:process.platform,arch:process.arch});
if(await readFile(path.join(output,'fate-build.json'),'utf8').catch(()=>null)===stamp&&await stat(path.join(output,'.next/BUILD_ID')).catch(()=>null)&&await stat(path.join(output,'node_modules/next/dist/bin/next')).catch(()=>null)){
  console.log('[pi-web] pinned build is current');process.exit(0);
}
function run(command,args,cwd){return new Promise((resolve,reject)=>{
  const child=spawn(command,args,{cwd,stdio:'inherit',shell:process.platform==='win32'&&command.endsWith('.cmd'),env:{...process.env,NEXT_TELEMETRY_DISABLED:'1',NODE_ENV:'production',HUSKY:'0'}});
  child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(new Error(`${command} exited ${code}`)));
});}
await mkdir(cache,{recursive:true});
const archive=path.join(cache,'source.tar.gz');
let bytes=await readFile(archive).catch(()=>null);
if(!bytes||createHash('sha256').update(bytes).digest('hex')!==digest){
  const {fetch,EnvHttpProxyAgent}=require('undici');
  const dispatcher=new EnvHttpProxyAgent();
  try{
    const response=await fetch(`https://codeload.github.com/agegr/pi-web/tar.gz/${revision}`,{signal:AbortSignal.timeout(60000),dispatcher});
    if(!response.ok)throw new Error(`pi-web source download failed: ${response.status}`);
    bytes=Buffer.from(await response.arrayBuffer());
  }finally{await dispatcher.close();}
  if(createHash('sha256').update(bytes).digest('hex')!==digest)throw new Error('pi-web source checksum mismatch');
  await writeFile(archive,bytes);
}
// Keep installed build dependencies, but replace every source directory from the
// verified archive so adaptations never accumulate across rebuilds.
await mkdir(source,{recursive:true});
for(const name of ['app','components','hooks','lib','public','bin','.next'])await rm(path.join(source,name),{recursive:true,force:true});
const tar=require('tar');await tar.x({file:archive,cwd:source,strip:1,filter:name=>!name.includes('/.git/')});
const npm=process.platform==='win32'?'npm.cmd':'npm';
const lockHash=createHash('sha256').update(await readFile(path.join(source,'package-lock.json'))).digest('hex');
if(await readFile(path.join(cache,'installed-lock'),'utf8').catch(()=>null)!==lockHash||!await stat(path.join(source,'node_modules/next/dist/bin/next')).catch(()=>null)){
  await run(npm,['ci','--include=dev','--no-audit','--no-fund'],source);
  await writeFile(path.join(cache,'installed-lock'),lockHash);
}
const {mount}=await import(pathToFileURL(path.join(here,'mount.mjs')).href);
await mount(source);
await run(process.execPath,[path.join(source,'node_modules/next/dist/bin/next'),'build','--webpack'],source);
const staging=output+'.staging';await rm(staging,{recursive:true,force:true});await mkdir(staging,{recursive:true});
try{
  for(const name of ['.next','public','bin','package.json','package-lock.json','LICENSE'])await cp(path.join(source,name),path.join(staging,name),{recursive:true,filter:file=>!file.includes(`${path.sep}.next${path.sep}cache`)});
  // Runtime config needs neither TypeScript nor upstream's build-only loaders.
  await writeFile(path.join(staging,'next.config.mjs'),'export default {basePath:"/pi-web",images:{unoptimized:true},experimental:{proxyClientMaxBodySize:"128mb"}};\n');
  await run(npm,['ci','--omit=dev','--no-audit','--no-fund'],staging);
  await writeFile(path.join(staging,'fate-build.json'),stamp);
  // An old successful bundle remains available if download/install/build fails.
  await rm(output+'.previous',{recursive:true,force:true});
  if(await stat(output).catch(()=>null))await rename(output,output+'.previous');
  await rename(staging,output);await rm(output+'.previous',{recursive:true,force:true});
  console.log('[pi-web] built 0.20.0 at /pi-web');
}catch(error){await rm(staging,{recursive:true,force:true});throw error;}
