// Run after the backend build. Uses temporary local runtime files and a local page;
// never opens the user's normal browser profile or application database.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {prepareLocalDefaults} from './defaults.mjs';
const root=process.env.FATE_SMOKE_ROOT||fileURLToPath(new URL('../../',import.meta.url));
const {McpClient}=await import(pathToFileURL(path.join(root,'apps/server/node_modules/@earendil-works/pi-mcp/dist/index.js')));
const {createServerTransport}=await import(pathToFileURL(path.join(root,'apps/server/dist/pi/mcpTransport.js')));
const {runProgram}=await import(pathToFileURL(path.join(root,'apps/server/dist/config/execution.js')));
const run=async(command,args,cwd,extraEnv={})=>{
 const result=await runProgram(command,args,{cwd,env:{...process.env,...extraEnv},timeoutMs:180000});
 if(result.exitCode!==0)throw new Error(`${command} exited ${result.exitCode}: ${result.output}`);
 return result.output;
};
const server=createServer((_req,res)=>{res.setHeader('content-type','text/html; charset=utf-8');res.end('<title>Fate native defaults</title><button onclick="this.textContent=\'clicked\'">test</button>');});
const home=await mkdtemp(path.join(tmpdir(),'fate 中文 native smoke '));
const report=[];
let installs=0;
try {
 const settings={root,home,skills:path.join(home,'skills'),run,
  install:async(name,args,cwd,env)=>{
   installs++;
   if(process.platform==='win32')await run(process.execPath,[path.join(path.dirname(process.execPath),'node_modules/npm/bin/npm-cli.js'),...args],cwd,env);
   else await run(name,args,cwd,env);
   if(process.platform==='linux'&&process.argv.includes('--install-browser-deps'))
    await run(process.execPath,[path.join(cwd,'node_modules/playwright/cli.js'),'install-deps','chromium'],cwd);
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
 const cli=(...args)=>process.platform==='win32'
  ?run(process.env.ComSpec||'cmd.exe',['/d','/c','playwright-cli.cmd',...args],home,env)
  :run('playwright-cli',args,home,env);
 try{
  const opened=await cli('-s=native-smoke','open',url);assert.doesNotMatch(opened,/### Error/);
  const result=await cli('-s=native-smoke','eval','document.title');assert.match(result,/Fate native defaults/);
  report.push({skill:'playwright-cli',navigation:true});
 }finally{await cli('-s=native-smoke','close').catch(()=>{});}
 const config=path.join(home,'recon-config.json');
 await writeFile(config,'\uFEFF'+JSON.stringify({baseUrl:url,waitMs:100,perRouteMs:100,routes:['/']}));
 await run(process.execPath,[path.join(env.FATE_SKILL_DIR,'api-recon/scripts/runtime_harvest.js'),config],home,env);
 assert.equal(JSON.parse(await readFile(path.join(home,'runtime_api.json'),'utf8')).shell.url,url+'/');
 report.push({skill:'api-recon',script:true,unicode_path:true,bom_config:true});
 report.push({dependency_installations:installs,restart_reused_cache:true,skill_files_preserved:true});
 console.log(JSON.stringify(report,null,2));
}finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(home,{recursive:true,force:true});}
