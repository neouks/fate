import {createHash} from 'node:crypto';
import {copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';

export function userConfigDir(env=process.env, platform=process.platform) {
  if (env.FATE_HOME?.trim()) return path.resolve(env.FATE_HOME.trim().replace(/^~(?=[/\\]|$)/,homedir()));
  if (platform === 'win32') return path.join(env.APPDATA || path.join(homedir(),'AppData','Roaming'),'Fate');
  if (platform === 'darwin') return path.join(homedir(),'Library','Application Support','Fate');
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir(),'.config'),'fate');
}

export function userCacheDir(env=process.env, platform=process.platform) {
  if (env.FATE_CACHE_DIR?.trim()) {
    const selected=env.FATE_CACHE_DIR.trim();
    return path.resolve(selected==='~'?homedir():selected.startsWith('~/')||selected.startsWith('~\\')
      ?path.join(homedir(),selected.slice(2)):selected);
  }
  return path.join(userConfigDir(env,platform),'cache');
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

export function modulesLocation(root,relative,env=process.env) {
  return {
    source:path.join(root,relative,'node_modules'),
    target:path.join(dependencyCache(root,env),relative,'node_modules'),
  };
}

/** Link installations from the current cache layout to stable project paths. */
export function linkCachedModules(root,relatives,env=process.env) {
  for(const relative of relatives) {
    const {source,target}=modulesLocation(root,relative,env);
    assertNoForeignLink(source,target);
    if(currentLink(source,target)) {
      if(path.resolve(path.dirname(source),readlinkSync(source))!==target) {
        unlinkSync(source);
        link(source,target);
      }
      continue;
    }
    if(existsSync(source))throw new Error(`依赖目录未使用当前用户缓存，请手动检查：${source}`);
    if(existsSync(target))link(source,target);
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

// pnpm links each package to its own dependency set. Copying that tree across
// volumes can turn Windows junctions into plain directories. Install at the
// final path instead, keeping both halves of the previous workspace for rollback.
export async function installCachedWorkspace(root, files, install, verify, env=process.env) {
  const cache=dependencyCache(root,env);
  const modules=['.','apps/server'];
  for(const file of files) {
    const destination=path.join(cache,file);
    mkdirSync(path.dirname(destination),{recursive:true,mode:0o700});
    copyFileSync(path.join(root,file),destination);
  }
  const prepared=[];
  detachCachedModules(root,modules,env);
  try {
    for(const relative of modules) {
      const {target}=modulesLocation(root,relative,env);
      const backup=target+'.previous';
      // A deployment lock excludes other installers. Recover an interrupted swap.
      if(existsSync(backup)) {
        rmSync(target,{recursive:true,force:true});
        renameSync(backup,target);
      }
      if(existsSync(target))renameSync(target,backup);
      prepared.push({target,backup});
    }
    await install(cache);
    linkCachedModules(root,modules,env);
    await verify();
  } catch(error) {
    detachCachedModules(root,modules,env);
    for(const {target,backup} of prepared.reverse()) {
      rmSync(target,{recursive:true,force:true});
      if(existsSync(backup))renameSync(backup,target);
    }
    linkCachedModules(root,modules,env);
    throw error;
  }
  for(const {backup} of prepared)rmSync(backup,{recursive:true,force:true});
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
