// Run after the backend build. Uses temporary local runtime files and a local page;
// never opens the user's normal browser profile or application database.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {prepareLocalDefaults} from './defaults.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const {McpClient}=await import(pathToFileURL(path.join(root,'apps/server/node_modules/@earendil-works/pi-mcp/dist/index.js')));
const {createServerTransport}=await import(pathToFileURL(path.join(root,'apps/server/dist/pi/mcpTransport.js')));
const run=(command,args,cwd,extraEnv={})=>new Promise((resolve,reject)=>{
 const child=spawn(command,args,{cwd,env:{...process.env,...extraEnv},stdio:['ignore','pipe','pipe']});
 let output='';child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>output+=data);
 const timer=setTimeout(()=>child.kill('SIGTERM'),180000);
 child.once('error',error=>{clearTimeout(timer);reject(error);});
 child.once('exit',code=>{clearTimeout(timer);code===0?resolve(output):reject(new Error(`${command} exited ${code}: ${output}`));});
});
const server=createServer((_req,res)=>{res.setHeader('content-type','text/html; charset=utf-8');res.end('<title>Fate native defaults</title><button onclick="this.textContent=\'clicked\'">test</button>');});
const home=await mkdtemp(path.join(tmpdir(),'fate native smoke '));
const report=[];
let installs=0;
try {
 const settings={root,home,skills:path.join(home,'skills'),run,
  install:async(name,args,cwd,env)=>{
   installs++;
   if(process.platform==='win32')return run(process.execPath,[path.join(path.dirname(process.execPath),'node_modules/npm/bin/npm-cli.js'),...args],cwd,env);
   return run(name,args,cwd,env);
  }};
 const env=await prepareLocalDefaults(settings);
 const reused=await prepareLocalDefaults({...settings,install:async()=>{throw new Error('restart unexpectedly downloaded dependencies');}});
 assert.deepEqual(env,reused);assert.equal(installs,1);
 Object.assign(process.env,env);
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const url=`http://127.0.0.1:${server.address().port}`;
 const configs=JSON.parse(await readFile(path.join(env.FATE_BUNDLE_DIR,'mcp.json'),'utf8'));
 for(const config of configs){
  const client=new McpClient({name:'fate-native-smoke',version:'1',requestTimeoutMs:60000});
  const transport=createServerTransport(config,home);
  try{
   await client.connect(transport);const tools=await client.listTools();
   const call=async(name,args)=>{
    assert.ok(tools.some(tool=>tool.name===name));const result=await client.callTool(name,args);
    assert.ok(!result.isError,JSON.stringify(result));return JSON.stringify(result);
   };
   const playwright=config.name==='playwright';
   await call(playwright?'browser_navigate':'navigate',{url});
   const result=await call(playwright?'browser_evaluate':'evaluate',playwright
    ?{function:'() => { document.querySelector("button").click(); return document.title + ":" + document.querySelector("button").textContent; }'}
    :{script:'document.querySelector("button").click(); document.title + ":" + document.querySelector("button").textContent'});
   assert.match(result,/Fate native defaults:clicked/);report.push({mcp:config.name,tools:tools.length,navigation:true,click:true});
  }catch(error){console.error(transport.stderr??'');throw error;}
  finally{await client.close();}
 }
 const {Module}=createRequire(import.meta.url)('node:module');Module._initPaths();
 const skillRequire=createRequire(path.join(env.FATE_SKILL_DIR,'api-recon/scripts/runtime_harvest.js'));
 assert.ok(skillRequire.resolve('puppeteer-core'));
 const cli=path.resolve(env.NODE_PATH.split(path.delimiter)[0],'@playwright/cli/playwright-cli.js');
 try{
  const opened=await run(process.execPath,[cli,'-s=native-smoke','open',url],home,env);assert.doesNotMatch(opened,/### Error/);
  const result=await run(process.execPath,[cli,'-s=native-smoke','eval','document.title'],home,env);assert.match(result,/Fate native defaults/);
  report.push({skill:'playwright-cli',navigation:true});
 }finally{await run(process.execPath,[cli,'-s=native-smoke','close'],home,env).catch(()=>{});}
 report.push({dependency_installations:installs,restart_reused_cache:true,skill_files_preserved:true});
 console.log(JSON.stringify(report,null,2));
}finally{await new Promise(resolve=>server.close(resolve));await rm(home,{recursive:true,force:true});}
