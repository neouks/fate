import {cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {userCacheDir,userConfigDir} from './dependency-cache.mjs';

function move(source,target) {
  try {renameSync(source,target);}
  catch(error) {
    if(error.code!=='EXDEV')throw error;
    const staging=`${target}.copying-${process.pid}`;
    if(existsSync(staging))throw new Error(`构建复制临时目录已存在：${staging}`);
    try {
      cpSync(source,staging,{recursive:true,errorOnExist:true,force:false});
      renameSync(staging,target);
      rmSync(source,{recursive:true});
    } catch(error) {
      rmSync(staging,{recursive:true,force:true});
      throw error;
    }
  }
}

function realpathIfExists(file) {
  try {return realpathSync(file);} catch(error) {if(error.code==='ENOENT')return undefined;throw error;}
}

function ensureLink(source,target,directory) {
  if(directory)mkdirSync(target,{recursive:true});
  let linked=false;
  try {linked=lstatSync(source).isSymbolicLink();}
  catch(error) {if(error.code!=='ENOENT')throw error;}
  if(linked) {
    const direct=path.resolve(path.dirname(source),readlinkSync(source));
    const resolvedSource=realpathIfExists(source),resolvedTarget=realpathIfExists(target);
    if(direct!==target && (!resolvedSource||resolvedSource!==resolvedTarget))
      throw new Error(`项目路径不是当前用户目录的链接，请手动检查：${source}`);
    return;
  }
  if(existsSync(source))throw new Error(`项目路径已有独立内容，请手动检查：${source}`);
  if(directory||process.platform!=='win32') {
    mkdirSync(path.dirname(source),{recursive:true});
    symlinkSync(target,source,process.platform==='win32'?'junction':directory?'dir':'file');
  }
}

export function prepareWorkspace(root,env=process.env) {
  const home=userConfigDir(env);
  mkdirSync(home,{recursive:true,mode:0o700});
  env.FATE_HOME=home;
  const cache=userCacheDir(env);
  mkdirSync(cache,{recursive:true});
  env.FATE_CACHE_DIR=cache;
  const entries=[
    ['config.json','config.json',false],['.env','.env',false],
    ['data','data',true],['artifacts','artifacts',true],
    ['.playwright-mcp','tools/playwright-mcp',true],
    ['apps/server/dist','build/server/dist',true],
    ['web/out','build/web/out',true],['web/.next','build/web/.next',true],
    ['web/tsconfig.tsbuildinfo','build/web/tsconfig.tsbuildinfo',false],
  ];
  for(const [source,target,directory] of entries) {
    ensureLink(path.join(root,source),path.join(home,target),directory);
  }
  return home;
}

export function linkBuildModules(root,env=process.env) {
  linkModules(path.join(userConfigDir(env),'build','web','node_modules'),path.join(root,'web','node_modules'));
  const serverModules=path.join(root,'apps','server','node_modules');
  const runtimeModules=path.join(userConfigDir(env),'build','server','node_modules');
  const serverManifest=path.join(root,'apps','server','package.json');
  const buildManifest=path.join(userConfigDir(env),'build','server','package.json');
  if(process.platform==='win32' && existsSync(serverModules) && existsSync(serverManifest)) {
    linkWindowsPackages(runtimeModules,serverModules,JSON.parse(readFileSync(serverManifest,'utf8')).dependencies);
  } else {
    linkModules(runtimeModules,serverModules);
  }
  if(existsSync(serverManifest)) {
    const content=readFileSync(serverManifest);
    if(existsSync(buildManifest) && readFileSync(buildManifest).equals(content))return;
    mkdirSync(path.dirname(buildManifest),{recursive:true});
    const temporary=`${buildManifest}.tmp-${process.pid}`;
    try {
      writeFileSync(temporary,content,{flag:'wx'});
      renameSync(temporary,buildManifest);
    } finally {rmSync(temporary,{force:true});}
  }
}

// Resolve each pnpm package on its own volume. A parent node_modules junction
// can leave relative pnpm links pointing outside the runtime's search path.
export function linkWindowsPackages(runtime,installed,dependencies) {
  const valid=/^(?:@[a-z0-9._-]+\/)?[a-z0-9_-][a-z0-9._-]*$/i;
  const packages=Object.keys(dependencies).map(name=>{
    if(!valid.test(name))throw new Error('无效依赖名称：'+name);
    return [name,realpathSync.native(path.join(installed,name))];
  });
  const marker=path.join(runtime,'.fate-runtime-links');
  let previous=[];
  try {
    const info=lstatSync(runtime);
    if(info.isSymbolicLink())unlinkSync(runtime);
    else if(!info.isDirectory()||!existsSync(marker))throw new Error('构建依赖路径已有独立内容：'+runtime);
    else previous=JSON.parse(readFileSync(marker,'utf8'));
  } catch(error){if(error.code!=='ENOENT')throw error;}
  mkdirSync(runtime,{recursive:true});
  for(const name of previous){
    if(Object.hasOwn(dependencies,name)||!valid.test(name))continue;
    const file=path.join(runtime,name);
    try{if(lstatSync(file).isSymbolicLink())unlinkSync(file);}
    catch(error){if(error.code!=='ENOENT')throw error;}
  }
  writeFileSync(marker,JSON.stringify(Object.keys(dependencies)));
  for(const [name,target] of packages)linkModules(path.join(runtime,name),target);
}

function linkModules(source,target) {
  if(!existsSync(target))return;
  const resolvedTarget=realpathSync(target);
  mkdirSync(path.dirname(source),{recursive:true});
  let linked=false;
  try {linked=lstatSync(source).isSymbolicLink();}
  catch(error) {if(error.code!=='ENOENT')throw error;}
  if(linked && realpathIfExists(source)===resolvedTarget)return;
  if(linked)unlinkSync(source);
  else if(existsSync(source))throw new Error(`构建依赖路径已有内容：${source}`);
  symlinkSync(resolvedTarget,source,process.platform==='win32'?'junction':'dir');
}

export function ensureBuildDirectory(root,name,env=process.env) {
  if(!name.startsWith('.next')||path.basename(name)!==name)
    throw new Error(`不支持的 Next 构建目录：${name}`);
  ensureLink(path.join(root,'web',name),path.join(userConfigDir(env),'build','web',name),true);
}

function publishOutput(root,name,env) {
  const source=path.join(root,'web',name),target=path.join(userConfigDir(env),'build','web',name);
  if(lstatSync(source).isSymbolicLink())return;
  const backup=`${target}.previous-${process.pid}`;
  if(existsSync(backup))throw new Error(`构建备份已存在：${backup}`);
  let backedUp=false;
  try {
    if(existsSync(target)) {renameSync(target,backup);backedUp=true;}
    move(source,target);
    symlinkSync(target,source,process.platform==='win32'?'junction':'dir');
  } catch(error) {
    if(existsSync(target)&&!existsSync(source))move(target,source);
    if(backedUp)renameSync(backup,target);
    throw error;
  }
  if(backedUp)rmSync(backup,{recursive:true,force:true});
}

export function publishBuildDirectory(root,name,env=process.env) {
  if(!name.startsWith('.next')||path.basename(name)!==name)
    throw new Error(`不支持的 Next 构建目录：${name}`);
  publishOutput(root,name,env);
}

export function publishStaticOutput(root,env=process.env) {
  publishOutput(root,'out',env);
}
