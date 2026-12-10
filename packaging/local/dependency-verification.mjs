import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';

function readInstalledVersion(file) {
  try {
    const version=JSON.parse(readFileSync(file,'utf8')).version;
    return typeof version==='string' ? version : null;
  } catch(error) {
    if(error.code==='ENOENT'||error instanceof SyntaxError)return null;
    throw error;
  }
}

/** Snapshot the installed graph marker and each directly resolved package. */
export function dependencySnapshot(directory,installedLock,includeDev=true) {
  let lock;
  try {lock=readFileSync(installedLock);}
  catch(error) {if(error.code==='ENOENT')return null;throw error;}
  const manifest=JSON.parse(readFileSync(path.join(directory,'package.json'),'utf8'));
  const dependencies={...manifest.dependencies,...(includeDev?manifest.devDependencies:{})};
  const versions=[];
  for(const name of Object.keys(dependencies).sort()) {
    const version=readInstalledVersion(path.join(directory,'node_modules',name,'package.json'));
    if(!version)return null;
    versions.push([name,version]);
  }
  return {lockHash:createHash('sha256').update(lock).digest('hex'),versions};
}

export function dependencyStampMatches(stamp,fingerprint,snapshot) {
  if(!snapshot)return false;
  try {
    const saved=JSON.parse(stamp);
    return saved.fingerprint===fingerprint&&JSON.stringify(saved.snapshot)===JSON.stringify(snapshot);
  } catch {return false;}
}
