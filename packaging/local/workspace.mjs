import {cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {userConfigDir} from './dependency-cache.mjs';

function move(source,target) {
  try {renameSync(source,target);}
  catch(error) {
    if(error.code!=='EXDEV')throw error;
    const staging=`${target}.migrating-${process.pid}`;
    if(existsSync(staging))throw new Error(`迁移临时目录已存在：${staging}`);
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

function migrate(source,target,directory) {
  mkdirSync(path.dirname(source),{recursive:true});
  mkdirSync(path.dirname(target),{recursive:true});
  let linked=false;
  try {linked=lstatSync(source).isSymbolicLink();}
  catch(error) {if(error.code!=='ENOENT')throw error;}
  if(linked) {
    const previous=realpathIfExists(source);
    if(previous && previous===realpathIfExists(target))return;
    if(!previous&&!existsSync(target))throw new Error(`旧链接目标不存在，请恢复数据后重试：${source}`);
    if(previous && existsSync(target))throw new Error(`迁移目标与旧链接均有内容：${source} -> ${target}`);
    if(previous)move(previous,target);
    unlinkSync(source);
  } else if(existsSync(source)) {
    if(existsSync(target))throw new Error(`迁移目标已有内容：${source} -> ${target}`);
    move(source,target);
  } else if(directory&&!existsSync(target))mkdirSync(target,{recursive:true});
  if(existsSync(target) && (directory||process.platform!=='win32'))
    symlinkSync(target,source,process.platform==='win32'?'junction':directory?'dir':'file');
}

function recoverGeneratedOutput(source,target) {
  if(!existsSync(source)||!existsSync(target)||lstatSync(source).isSymbolicLink())return;
  const abandoned=`${target}.incomplete-${Date.now()}-${process.pid}`;
  move(source,abandoned);
  symlinkSync(target,source,process.platform==='win32'?'junction':'dir');
  console.warn(`已保留中断构建产物：${abandoned}`);
}

export function prepareWorkspace(root,env=process.env) {
  const home=userConfigDir(env);
  mkdirSync(home,{recursive:true,mode:0o700});
  env.FATE_HOME=home;
  const entries=[
    ['config.json','config.json',false],['.env','.env',false],
    ['data','data',true],['artifacts','artifacts',true],
    ['.playwright-mcp','tools/playwright-mcp',true],
    ['apps/server/data','legacy/server-data',true],
    ['apps/server/dist','build/server/dist',true],
    ['web/out','build/web/out',true],['web/.next','build/web/.next',true],
    ['web/tsconfig.tsbuildinfo','build/web/tsconfig.tsbuildinfo',false],
  ];
  for(const name of readdirSync(path.join(root,'web')))
    if(name.startsWith('.next-'))entries.push([`web/${name}`,`build/web/${name}`,true]);
  for(const [source,target,directory] of entries) {
    const oldPath=path.join(root,source),newPath=path.join(home,target);
    if(source==='web/out'||source.startsWith('web/.next'))recoverGeneratedOutput(oldPath,newPath);
    migrate(oldPath,newPath,directory);
  }
  return home;
}

export function linkBuildModules(root,env=process.env) {
  linkModules(path.join(userConfigDir(env),'build','web','node_modules'),path.join(root,'web','node_modules'));
  linkModules(path.join(userConfigDir(env),'build','server','node_modules'),path.join(root,'apps','server','node_modules'));
  const serverManifest=path.join(root,'apps','server','package.json');
  const buildManifest=path.join(userConfigDir(env),'build','server','package.json');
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
  migrate(path.join(root,'web',name),path.join(userConfigDir(env),'build','web',name),true);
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
