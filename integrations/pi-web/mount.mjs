import {readFile,writeFile,readdir} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';

/** Build-time URL adaptation only; no agent/session/tool behavior patches. */
export async function mount(root){
  const require=createRequire(path.join(root,'package.json'));
  const ts=require('typescript');
  const prefix='/pi-web';
  async function files(dir){const rows=await readdir(dir,{withFileTypes:true});return(await Promise.all(rows.map(e=>e.isDirectory()?files(path.join(dir,e.name)):[path.join(dir,e.name)]))).flat();}
  const counts={api:0,assets:0};
  // Parse literals rather than replacing arbitrary text (user content, prompts,
  // tool schemas and filesystem paths must remain byte-for-byte upstream).
  for(const dir of ['app','components','hooks','lib'])for(const file of await files(path.join(root,dir))){
    if(!/\.tsx?$/.test(file)||file.includes('.test.'))continue;
    if(path.basename(file)==='request-security.ts')continue;
    const text=await readFile(file,'utf8'),edits=[];
    const ast=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true);
    const visit=node=>{
      if(ts.isStringLiteral(node)||ts.isNoSubstitutionTemplateLiteral(node)||ts.isTemplateHead(node)){
        const value=node.text;
        if(/^\/api(?:\/|\?|$)/.test(value)||/^\/(?:icons\/|sw\.js|manifest\.webmanifest|offline\.html)/.test(value)){
          counts[value.startsWith('/api')?'api':'assets']++;
          edits.push(node.getStart(ast)+1);
        }
      }
      ts.forEachChild(node,visit);
    };visit(ast);
    let next=text;for(const at of edits.sort((a,b)=>b-a))next=next.slice(0,at)+prefix+next.slice(at);
    if(next!==text)await writeFile(file,next);
  }
  if(counts.api<100||counts.assets<5)throw new Error('Unexpected upstream URL layout');
  async function replace(file,from,to,count){
    const full=path.join(root,file),text=await readFile(full,'utf8');
    if(text.split(from).length-1!==count)throw new Error(`Upstream adaptation mismatch: ${file}`);
    await writeFile(full,text.split(from).join(to));
  }
  await replace('next.config.ts','  outputFileTracingRoot: configDir,','  basePath: "/pi-web",\n  outputFileTracingRoot: configDir,',1);
  // router adds basePath itself, whereas browser URLs already contain it.
  await replace('components/AppShell.tsx','window.location.pathname','(window.location.pathname.replace(/^\\/pi-web(?=\\/|$)/, "") || "/")',2);
  await replace('components/PwaRegistration.tsx','scope: "/"','scope: "/pi-web/"',1);
  for(const key of ['id','start_url','scope'])await replace('app/manifest.webmanifest/route.ts',`${key}: "/"`,`${key}: "/pi-web/"`,1);
  await replace('components/SettingsPanel.tsx','window.location.replace("/login")','window.location.replace("/pi-web/login")',1);
  // The embedded UI shares FATE login; its private service credential is never
  // sent to the browser. Hide upstream's separate password/logout control.
  await replace('app/api/web-auth/route.ts','{ enabled, authenticated }','{ enabled: false, authenticated }',1);
  let sw=await readFile(path.join(root,'public/sw.js'),'utf8');
  sw=sw.replaceAll('"pi-web"','"fate-pi-web"').replace(/(["'`])\/(?!\/)/g,'$1/pi-web/');
  await writeFile(path.join(root,'public/sw.js'),sw);
  await replace('public/offline.html','src="/icons/','src="/pi-web/icons/',1);
  // URL(request.url) retains the prefix; NextRequest.nextUrl.pathname strips it.
  await replace('lib/request-security.ts','new URL(request.url)','new URL(request.url.replace(/(https?:\\/\\/[^/]+)\\/pi-web(?=\\/|$)/, "$1"))',2);
  await replace('lib/web-push.ts','url: `/?session=','url: `/pi-web/?session=',1);
  // Keep middleware route checks relative to basePath; Next's matcher handles it.
  await replace('proxy.ts','new URL("/login", request.url)','new URL("/pi-web/login", request.url)',1);
  await replace('proxy.ts','new URL("/", request.url)','new URL("/pi-web/", request.url)',2);
  await replace('app/login/page.tsx','window.location.replace(safeDestination())','window.location.replace("/pi-web/")',1);
  console.log(`[pi-web] mounted ${counts.api} API URLs and ${counts.assets} assets`);
}
