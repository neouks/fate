import {createHash} from 'node:crypto';
import {existsSync,readFileSync,realpathSync} from 'node:fs';
import {createRequire} from 'node:module';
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

// Direct versions alone cannot detect a flattened or broken pnpm link tree.
// Resolve from the actual package directory, including packages with ESM-only exports.
export function missingWorkspaceDependency(directory,snapshot) {
  for(const [name] of snapshot.versions) {
    const file=realpathSync.native(path.join(directory,'node_modules',name,'package.json'));
    const pkg=JSON.parse(readFileSync(file,'utf8'));
    const lookup=createRequire(file);
    for(const child of Object.keys(pkg.dependencies??{})) {
      if(Object.hasOwn(pkg.optionalDependencies??{},child))continue;
      const paths=lookup.resolve.paths(child)??[];
      if(!paths.some(folder=>existsSync(path.join(folder,child,'package.json'))))return `${name} → ${child}`;
    }
  }
}
