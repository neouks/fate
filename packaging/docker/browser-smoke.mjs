// Run inside a fresh Fate container. Uses the same PI client and transport as Fate,
// and the exact migrated database configurations; no model or external website.
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {McpClient} from '/app/apps/server/node_modules/@earendil-works/pi-mcp/dist/index.js';
import {createServerTransport} from '/app/apps/server/dist/pi/mcpTransport.js';
const require=createRequire('/app/apps/server/package.json');
const {Client}=require('pg');
const db=new Client({host:'127.0.0.1',user:'fate',database:'fate',password:readFileSync('/data/postgres-password','utf8').trim()});
const http=createServer((_req,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<title>Fate bundled browser</title><h1>浏览器验证</h1><button onclick="this.textContent=\'clicked\'">probe</button>');});
await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve));
const url=`http://127.0.0.1:${http.address().port}`;
const report=[];
const exec=promisify(execFile);
try{
 await db.connect();
 const {rows}=await db.query("SELECT name,transport,command,args,env,enabled FROM mcp_servers WHERE name IN ('playwright','chrome-devtools') ORDER BY name");
 assert.equal(rows.length,2);
 for(const server of rows){
  assert.equal(server.enabled,true);
  const client=new McpClient({name:'fate-image-smoke',version:'1',requestTimeoutMs:60000});
  const transport=createServerTransport(server,'/data/app');
  try{
   await client.connect(transport);
   const tools=await client.listTools();
   const call=async(name,args)=>{
    assert.ok(tools.some(t=>t.name===name),`${server.name}: ${name} not exposed`);
    const result=await client.callTool(name,args);
    assert.ok(!result.isError,JSON.stringify(result));return JSON.stringify(result);
   };
   const playwright=server.name==='playwright';
   await call(playwright?'browser_navigate':'navigate',{url});
   const result=await call(playwright?'browser_evaluate':'evaluate',playwright
     ?{function:'() => { document.querySelector("button").click(); return document.title + ":" + document.querySelector("button").textContent; }'}
     :{script:'document.querySelector("button").click(); document.title + ":" + document.querySelector("button").textContent'});
   assert.match(result,/Fate bundled browser:clicked/);
   report.push({mcp:server.name,tools:tools.length,navigation:true,interaction:true});
  }catch(error){console.error(transport.stderr??'');throw error;}
  finally{await client.close();}
 }
 // Bundled Skill commands must also use system Chromium, not a missing downloaded Chrome.
 try{
  await exec('bash',['-lc','command -v playwright-cli'],{timeout:5000});
  const opened=await exec('playwright-cli',['-s=fate-smoke','open',url],{timeout:60000});
  assert.doesNotMatch(opened.stdout,/### Error/);
  const checked=await exec('playwright-cli',['-s=fate-smoke','eval','document.title'],{timeout:30000});
  assert.match(checked.stdout,/Fate bundled browser/);
  report.push({skill:'playwright-cli',navigation:true});
 }finally{await exec('playwright-cli',['-s=fate-smoke','close'],{timeout:30000}).catch(()=>{});}
 const puppeteer=createRequire('/data/skills/api-recon/scripts/runtime_harvest.js')('puppeteer-core');
 const browser=await puppeteer.launch({executablePath:process.env.CHROMIUM,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
 try{const page=await browser.newPage();await page.goto(url);assert.equal(await page.title(),'Fate bundled browser');report.push({skill:'api-recon',puppeteer:true});}
 finally{await browser.close();}
 const work=mkdtempSync(path.join(tmpdir(),'fate 中文 skill '));
 try{
  const config=path.join(work,'config.json');
  writeFileSync(config,'\uFEFF'+JSON.stringify({baseUrl:url,waitMs:100,perRouteMs:100,routes:['/']}));
  await exec(process.execPath,['/data/skills/api-recon/scripts/runtime_harvest.js',config],{timeout:60000});
  assert.equal(JSON.parse(readFileSync(path.join(work,'runtime_api.json'),'utf8')).shell.url,url+'/');
  report.push({skill:'api-recon',script:true,unicode_path:true,bom_config:true});
 }finally{rmSync(work,{recursive:true,force:true});}
 console.log(JSON.stringify(report));
}finally{await db.end();await new Promise(resolve=>http.close(resolve));}
