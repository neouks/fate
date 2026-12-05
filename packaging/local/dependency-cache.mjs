import {createHash} from 'node:crypto';
import {cpSync, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';

export function userConfigDir(env=process.env, platform=process.platform) {
  if (env.FATE_HOME?.trim()) return path.resolve(env.FATE_HOME.trim().replace(/^~(?=[/\\]|$)/,homedir()));
  if (platform === 'win32') return path.join(env.APPDATA || path.join(homedir(),'AppData','Roaming'),'Fate');
  if (platform === 'darwin') return path.join(homedir(),'Library','Application Support','Fate');
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir(),'.config'),'fate');
}

function legacyCacheDir(env=process.env, platform=process.platform) {
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(homedir(),'AppData','Local'),'Fate','Cache');
  if (platform === 'darwin') return path.join(homedir(),'Library','Caches','Fate');
  return path.join(env.XDG_CACHE_HOME || path.join(homedir(),'.cache'),'fate');
}

export function userCacheDir(env=process.env, platform=process.platform) {
  if (env.FATE_CACHE_DIR?.trim()) {
    const selected=env.FATE_CACHE_DIR.trim();
    return path.resolve(selected==='~'?homedir():selected.startsWith('~/')||selected.startsWith('~\\')
      ?path.join(homedir(),selected.slice(2)):selected);
  }
  return path.join(userConfigDir(env,platform),'cache');
}

function migrateLegacyCache(env=process.env) {
  if (env.FATE_CACHE_DIR) return;
  const previous=legacyCacheDir(env), target=userCacheDir(env);
  if (!existsSync(previous) || currentLink(previous,target)) return;
  if (existsSync(target)) throw new Error(`旧依赖缓存与新缓存均有内容，请先检查：${previous}、${target}`);
  moveDirectory(previous,target);
  link(previous,target);
}

export function dependencyCache(root, env=process.env) {
  const identity=createHash('sha256').update(path.resolve(root)).digest('hex').slice(0,16);
  return path.join(userCacheDir(env), 'dependencies', identity);
}

function moveDirectory(source, target) {
  mkdirSync(path.dirname(target), {recursive:true, mode:0o700});
  try {renameSync(source,target);}
  catch(error) {
    if(error.code!=='EXDEV')throw error;
    cpSync(source,target,{recursive:true,force:false,errorOnExist:true});
    rmSync(source,{recursive:true,force:true});
  }
}

function link(source,target) {
  mkdirSync(path.dirname(source),{recursive:true});
  symlinkSync(target,source,process.platform==='win32'?'junction':'dir');
}

function currentLink(source,target) {
  try {
    if(!lstatSync(source).isSymbolicLink())return false;
    return path.resolve(path.dirname(source),readlinkSync(source))===target || realpathSync(source)===realpathSync(target);
  } catch(error) {
    if(error.code==='ENOENT')return false;
    throw error;
  }
}

function assertNoForeignLink(source,target) {
  try {
    if(lstatSync(source).isSymbolicLink()&&!currentLink(source,target))
      throw new Error(`依赖目录是其他位置的链接，请先检查：${source}`);
  } catch(error) {
    if(error.code!=='ENOENT')throw error;
  }
}

function discardBrokenLink(source) {
  try {
    if(!lstatSync(source).isSymbolicLink())return;
    realpathSync(source);
  } catch(error) {
    if(error.code!=='ENOENT')throw error;
    try {unlinkSync(source);} catch(unlinkError) {if(unlinkError.code!=='ENOENT')throw unlinkError;}
  }
}

export function modulesLocation(root,relative,env=process.env) {
  return {
    source:path.join(root,relative,'node_modules'),
    target:path.join(dependencyCache(root,env),relative,'node_modules'),
  };
}

/** Migrate existing installs without reinstalling, then restore a stable project path. */
export function linkCachedModules(root,relatives,env=process.env) {
  migrateLegacyCache(env);
  for(const relative of relatives) {
    const {source,target}=modulesLocation(root,relative,env);
    discardBrokenLink(source);
    assertNoForeignLink(source,target);
    if(currentLink(source,target)) {
      if(path.resolve(path.dirname(source),readlinkSync(source))!==target) {
        unlinkSync(source);
        link(source,target);
      }
      continue;
    }
    if(existsSync(source))publishModules(root,[relative],env);
    else if(existsSync(target))link(source,target);
  }
}

/** Keep the cached install intact while a new install is in progress. */
export function detachCachedModules(root,relatives,env=process.env) {
  for(const relative of relatives) {
    const {source,target}=modulesLocation(root,relative,env);
    assertNoForeignLink(source,target);
    if(currentLink(source,target))unlinkSync(source);
  }
}

export function restoreCachedModules(root,relatives,env=process.env) {
  for(const relative of relatives) {
    const {source,target}=modulesLocation(root,relative,env);
    if(!existsSync(target))continue;
    try {
      if(lstatSync(source).isSymbolicLink())unlinkSync(source);
      else rmSync(source,{recursive:true,force:true});
    } catch(error) {
      if(error.code!=='ENOENT')throw error;
    }
    link(source,target);
  }
}

/** Publish a successful local install, preserving its predecessor on failure. */
export function publishModules(root,relatives,env=process.env) {
  const entries=relatives.map(relative=>modulesLocation(root,relative,env)).filter(({source,target})=>!currentLink(source,target));
  for(const {source,target} of entries) {
    assertNoForeignLink(source,target);
    if(!existsSync(source))throw new Error(`依赖安装目录不存在：${source}`);
    const backup=`${target}.previous-${process.pid}`;
    if(existsSync(backup))throw new Error(`依赖缓存备份已存在：${backup}`);
  }
  const published=[];
  try {
    for(const {source,target} of entries) {
      const backup=`${target}.previous-${process.pid}`;
      if(existsSync(target))renameSync(target,backup);
      published.push({source,target,backup});
      moveDirectory(source,target);
      link(source,target);
    }
  } catch(error) {
    for(const {source,target,backup} of published.reverse()) {
      if(currentLink(source,target))unlinkSync(source);
      if(existsSync(target)){
        if(!existsSync(source))moveDirectory(target,source);
        else rmSync(target,{recursive:true,force:true});
      }
      if(existsSync(backup)){
        renameSync(backup,target);
        if(existsSync(source))rmSync(source,{recursive:true,force:true});
        link(source,target);
      }
    }
    throw error;
  }
  for(const {backup} of published)if(existsSync(backup))rmSync(backup,{recursive:true,force:true});
}
