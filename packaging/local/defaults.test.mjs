import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {initializeSkills,localMcpDefaults,prepareLocalDefaults} from './defaults.mjs';

function fixture(t){
 const root=mkdtempSync(path.join(tmpdir(),'fate local defaults '));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 return root;
}
function file(root,name,value){const target=path.join(root,name);mkdirSync(path.dirname(target),{recursive:true});writeFileSync(target,value);return target;}
const dependencies={'@playwright/mcp':'0.0.86','chrome-devtools-mcp':'1.16.0','@playwright/cli':'0.1.25','puppeteer-core':'23.11.1'};
function fakeInstall(directory){
 file(directory,'node_modules/.package-lock.json','locked');
 for(const [name,version] of Object.entries(dependencies))file(directory,`node_modules/${name}/package.json`,JSON.stringify({version,bin:name==='@playwright/mcp'?{'playwright-mcp':'cli.js'}:{'chrome-devtools-mcp':'bin/server.js'}}));
}

test('initial Skill copy preserves existing edits and never restores deleted files',t=>{
 const root=fixture(t),source=path.join(root,'source'),target=path.join(root,'target');
 file(source,'one/SKILL.md','bundled');file(source,'two/SKILL.md','two');
 file(target,'one/SKILL.md','user edit');file(source,'one/node_modules/private','ignored');
 initializeSkills(source,target);
 assert.equal(readFileSync(path.join(target,'one/SKILL.md'),'utf8'),'user edit');
 assert.ok(!existsSync(path.join(target,'one/node_modules')));
 rmSync(path.join(target,'two'),{recursive:true});
 initializeSkills(source,target);assert.ok(!existsSync(path.join(target,'two')));
});

test('native MCP commands use argument arrays and absolute node, preserving paths with spaces',t=>{
 const root=fixture(t);file(root,'package.json','{}');fakeInstall(root);
 const browser=path.join(root,'浏览器 with spaces','chrome.exe');
 const servers=localMcpDefaults(root,browser,{node:'C:\\Program Files\\node.exe'});
 assert.ok(servers.every(server=>server.command==='C:\\Program Files\\node.exe'));
 assert.equal(servers[0].args.at(-1),browser);
 assert.ok(servers[1].args.includes(`--executablePath=${browser}`));
 assert.ok(servers.every(server=>!server.args.some(arg=>arg.includes('no-sandbox'))));
 assert.ok(localMcpDefaults(root,browser,{noSandbox:true})[0].args.includes('--no-sandbox'));
});

test('native startup installs once, repairs missing dependencies and publishes only a usable runtime',async t=>{
 const root=fixture(t),home=path.join(root,'home'),skills=path.join(home,'skills');
 file(root,'packaging/docker/browser/package.json',JSON.stringify({dependencies}));
 file(root,'packaging/docker/browser/package-lock.json','{}');file(root,'skills/api-recon/SKILL.md','api');
 const browser=file(root,'Chrome Application/chrome','fake executable');
 let installs=0,checks=0,lastDirectory;
 const options={root,home,skills,env:{PATH:'/original/bin'},findBrowser:()=>browser,
  install:async(_name,_args,directory)=>{installs++;lastDirectory=directory;fakeInstall(directory);},
  run:async(command,args)=>{checks++;assert.equal(command,process.execPath);assert.equal(path.basename(args[0]),'verify-browser.mjs');assert.equal(args[1],browser);}};
 const first=await prepareLocalDefaults(options);const second=await prepareLocalDefaults(options);
 assert.deepEqual(first,second);assert.equal(installs,1);assert.equal(checks,2);
 assert.ok(existsSync(path.join(skills,'api-recon/SKILL.md')));
 assert.equal(JSON.parse(readFileSync(path.join(first.FATE_BUNDLE_DIR,'mcp.json'))).length,2);
 rmSync(path.join(lastDirectory,'node_modules','puppeteer-core'),{recursive:true});
 await prepareLocalDefaults(options);assert.equal(installs,2);
 const failedHome=path.join(root,'failed');
 await assert.rejects(prepareLocalDefaults({...options,home:failedHome,run:async()=>{throw new Error('missing library');}}),/missing library/);
 assert.ok(!existsSync(path.join(failedHome,'runtime/defaults/mcp.json')));
});

test('missing browser downloads once and a failed download remains retryable',async t=>{
 const root=fixture(t),home=path.join(root,'home');
 file(root,'packaging/docker/browser/package.json',JSON.stringify({dependencies}));
 file(root,'packaging/docker/browser/package-lock.json','{}');file(root,'skills/api-recon/SKILL.md','api');
 const executable=path.join(home,'downloaded','chromium');let downloads=0,fail=true;
 const options={root,home,skills:path.join(home,'skills'),env:{},findBrowser:()=>undefined,
  install:async(_name,_args,directory)=>{
   fakeInstall(directory);
   file(directory,'node_modules/playwright/package.json',JSON.stringify({main:'index.cjs'}));
   file(directory,'node_modules/playwright/index.cjs',`module.exports={chromium:{executablePath:()=>${JSON.stringify(executable)}}}`);
  },
  run:async(command,args,_cwd,env)=>{
   if(args[1]==='install'){downloads++;assert.deepEqual(args.slice(-2),['install','chromium']);assert.equal(env.PLAYWRIGHT_BROWSERS_PATH,path.join(home,'cache','browsers'));
    if(fail)throw new Error('download interrupted');file(home,'downloaded/chromium','executable');
   }else {assert.equal(command,process.execPath);assert.equal(args[1],executable);}
  }};
 await assert.rejects(prepareLocalDefaults(options),/download interrupted/);
 assert.ok(!existsSync(path.join(home,'runtime/defaults/mcp.json')));
 fail=false;await prepareLocalDefaults(options);await prepareLocalDefaults(options);
 assert.equal(downloads,2);
});
