import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync} from 'node:fs';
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
// final path instead, keeping each affected module tree available for rollback.
export async function installCachedWorkspace(root, modules, files, install, verify, env=process.env, transaction) {
  const cache=dependencyCache(root,env);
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
      if(transaction) {
        transaction.preserve(target);
        continue;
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
