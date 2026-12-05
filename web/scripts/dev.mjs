import {spawn} from 'node:child_process';
import {lstatSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {ensureBuildDirectory,linkBuildModules} from '../../packaging/local/workspace.mjs';

const require=createRequire(import.meta.url);
const cli=require.resolve('next/dist/bin/next');
const modules=join(dirname(fileURLToPath(import.meta.url)),'..','node_modules');
ensureBuildDirectory(join(dirname(fileURLToPath(import.meta.url)),'..','..'),process.env.NEXT_DIST_DIR??'.next');
linkBuildModules(join(dirname(fileURLToPath(import.meta.url)),'..','..'));
const externalModules=lstatSync(modules).isSymbolicLink();
const child=spawn(process.execPath,[cli,'dev',...(externalModules?['--webpack']:[]),...process.argv.slice(2)],{
  stdio:'inherit',
  env:process.env,
});
process.exitCode=await new Promise((resolve,reject)=>{
  child.once('error',reject);
  child.once('close',code=>resolve(code??1));
});
