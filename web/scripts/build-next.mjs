import {spawn} from 'node:child_process';
import {lstatSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {ensureBuildDirectory,linkBuildModules,publishBuildDirectory,publishStaticOutput} from '../../packaging/local/workspace.mjs';

const require=createRequire(import.meta.url);
const cli=require.resolve('next/dist/bin/next');
const root=join(dirname(fileURLToPath(import.meta.url)),'..','..');

export async function buildNext(staticExport) {
  const name=process.env.NEXT_DIST_DIR??'.next';
  ensureBuildDirectory(root,name);
  linkBuildModules(root);
  const externalModules=lstatSync(join(root,'web','node_modules')).isSymbolicLink();
  // Next can restart its CLI in an interactive terminal; argv[1] must be its real entry point.
  const build=spawn(process.execPath,[cli,'build',...(externalModules?['--webpack']:[]),...process.argv.slice(2)],{
    env:staticExport?{...process.env,NEXT_EXPORT:'1'}:process.env,
    stdio:'inherit',
  });
  const code=await new Promise((resolve,reject)=>{
    build.once('error',reject);
    build.once('close',value=>resolve(value??1));
  });
  if(code===0) {
    publishBuildDirectory(root,name);
    if(staticExport&&!process.env.FATE_BUILD_STAGING)publishStaticOutput(root);
  }
  return code;
}
