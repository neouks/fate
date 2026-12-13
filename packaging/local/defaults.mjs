import {createHash} from 'node:crypto';
import {cpSync,existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {dependencySnapshot,dependencyStampMatches} from './dependency-verification.mjs';

function save(file,text) {
  const temporary=`${file}.${process.pid}.tmp`;
  try {writeFileSync(temporary,text);renameSync(temporary,file);}
  finally {rmSync(temporary,{force:true});}
}

export function initializeSkills(source,destination) {
  mkdirSync(destination,{recursive:true});
  const marker=path.join(destination,'.fate-default-skills-v1');
  if(existsSync(marker))return;
  if(path.resolve(source)!==path.resolve(destination))cpSync(source,destination,{
    recursive:true,force:false,errorOnExist:false,
    filter:file=>!['node_modules','.DS_Store','.git'].includes(path.basename(file)),
  });
  save(marker,'done\n');
}

export function localMcpDefaults(directory,executable,{node=process.execPath,noSandbox=false}={}) {
  const require=createRequire(path.join(directory,'package.json'));
  const bin=(name,key)=>{
    const manifest=require(path.join(directory,'node_modules',name,'package.json'));
    return path.resolve(directory,'node_modules',name,typeof manifest.bin==='string'?manifest.bin:manifest.bin[key]);
  };
  return [
    {name:'playwright',command:node,args:[bin('@playwright/mcp','playwright-mcp'),'--headless','--isolated','--executable-path',executable,...(noSandbox?['--no-sandbox']:[])]},
    {name:'chrome-devtools',command:node,args:[bin('chrome-devtools-mcp','chrome-devtools-mcp'),'--slim','--headless','--isolated',`--executablePath=${executable}`,'--no-usage-statistics',...(noSandbox?['--chromeArg=--no-sandbox']:[])]},
  ];
}

export function installedBrowser(env=process.env,platform=process.platform) {
  if(env.FATE_BROWSER_EXECUTABLE_PATH){
    if(!existsSync(env.FATE_BROWSER_EXECUTABLE_PATH))throw new Error('FATE_BROWSER_EXECUTABLE_PATH 指定的浏览器不存在');
    return env.FATE_BROWSER_EXECUTABLE_PATH;
  }
  const candidates=platform==='darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
    : platform==='win32'
      ? [env.PROGRAMFILES,env['PROGRAMFILES(X86)'],env['ProgramFiles(x86)'],env.LOCALAPPDATA].filter(Boolean).flatMap(base=>[
          path.join(base,'Google','Chrome','Application','chrome.exe'),path.join(base,'Microsoft','Edge','Application','msedge.exe')])
      : ['/usr/bin/chromium','/usr/bin/chromium-browser','/usr/bin/google-chrome','/opt/google/chrome/chrome'];
  return candidates.find(file=>existsSync(file));
}

/** Shared pinned dependencies, installed in the user's cache, not the checkout.
 * npm and browser downloads happen only on a missing/mismatched installation. */
export async function prepareLocalDefaults({root,home,skills,install,run,env=process.env,findBrowser=installedBrowser}) {
  const source=path.join(root,'packaging/docker/browser');
  const manifest=readFileSync(path.join(source,'package.json'));
  const lock=readFileSync(path.join(source,'package-lock.json'));
  const fingerprint=createHash('sha256').update(manifest).update(lock)
    .update(JSON.stringify([process.platform,process.arch,process.versions.modules])).digest('hex');
  const directory=path.join(home,'cache','browser-tools',fingerprint.slice(0,16));
  mkdirSync(directory,{recursive:true});
  writeFileSync(path.join(directory,'package.json'),manifest);
  writeFileSync(path.join(directory,'package-lock.json'),lock);
  const stamp=path.join(directory,'.fate-browser-dependencies');
  const installedLock=path.join(directory,'node_modules','.package-lock.json');
  if(!dependencyStampMatches(existsSync(stamp)?readFileSync(stamp,'utf8'):'',fingerprint,dependencySnapshot(directory,installedLock,false))){
    console.log('正在准备默认 MCP 和 Skill 的浏览器工具依赖…');
    rmSync(stamp,{force:true});
    await install('npm',['ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund'],directory,
      {PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:'1',PUPPETEER_SKIP_DOWNLOAD:'true'});
    const snapshot=dependencySnapshot(directory,installedLock,false);
    if(!snapshot)throw new Error('默认浏览器工具依赖安装不完整，请重试启动。');
    save(stamp,JSON.stringify({fingerprint,snapshot}));
  }
  const browsers=env.PLAYWRIGHT_BROWSERS_PATH||path.join(home,'cache','browsers');
  let executable=findBrowser(env);
  if(!executable){
    const cli=path.join(directory,'node_modules','playwright','cli.js');
    // The package's registry resolves the exact browser revision for this locked version.
    const require=createRequire(path.join(directory,'package.json'));
    const previous=process.env.PLAYWRIGHT_BROWSERS_PATH;
    process.env.PLAYWRIGHT_BROWSERS_PATH=browsers;
    try {executable=require('playwright').chromium.executablePath();}
    finally {if(previous===undefined)delete process.env.PLAYWRIGHT_BROWSERS_PATH;else process.env.PLAYWRIGHT_BROWSERS_PATH=previous;}
    if(!existsSync(executable)){
      console.log('未发现本机 Chrome/Edge，正在下载默认 Chromium 浏览器…');
      await run(process.execPath,[cli,'install','chromium'],directory,{PLAYWRIGHT_BROWSERS_PATH:browsers},'浏览器下载进行中');
    }
    if(!existsSync(executable))throw new Error('Chromium 安装不完整，请重试或设置 FATE_BROWSER_EXECUTABLE_PATH。');
  }
  // Chrome on Windows does not reliably exit for --version. A real headless
  // launch checks all platforms, including missing Linux shared libraries.
  const noSandbox=env.PLAYWRIGHT_MCP_SANDBOX==='false'||(process.platform==='linux'&&process.getuid?.()===0);
  const probe=path.join(directory,'verify-browser.mjs');
  writeFileSync(probe,`import {chromium} from 'playwright';
const browser=await chromium.launch({executablePath:process.argv[2],headless:true,timeout:20000,chromiumSandbox:process.argv[3]!=='1'});
try {console.log('默认浏览器已就绪：'+browser.version());} finally {await browser.close();}
`);
  try {await run(process.execPath,[probe,executable,noSandbox?'1':'0'],directory,{},'浏览器检查进行中');}
  catch(error){throw new Error('默认浏览器启动检查失败，请检查系统共享库与 Chromium 沙箱权限；Linux 受限环境可配置可用的沙箱，或在已隔离环境显式设置 PLAYWRIGHT_MCP_SANDBOX=false。',{cause:error});}
  const servers=localMcpDefaults(directory,executable,{noSandbox});
  const bundle=path.join(home,'runtime','defaults');mkdirSync(bundle,{recursive:true});
  save(path.join(bundle,'mcp.json'),JSON.stringify(servers,null,2)+'\n');
  initializeSkills(path.join(root,'skills'),skills);
  const modules=path.join(directory,'node_modules');
  return {
    FATE_BUNDLE_DIR:bundle,FATE_SKILL_DIR:skills,
    PATH:[path.join(modules,'.bin'),env.PATH].filter(Boolean).join(path.delimiter),
    NODE_PATH:[modules,env.NODE_PATH].filter(Boolean).join(path.delimiter),
    CHROMIUM:executable,PLAYWRIGHT_MCP_EXECUTABLE_PATH:executable,
    PLAYWRIGHT_MCP_HEADLESS:'true',...(noSandbox?{PLAYWRIGHT_MCP_SANDBOX:'false'}:{}),
    PLAYWRIGHT_BROWSERS_PATH:browsers,
  };
}
