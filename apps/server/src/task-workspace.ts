import {lstatSync,mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';

const MANIFEST='.fate-workspace.json';
const id=(value:number)=>{if(!Number.isSafeInteger(value)||value<1)throw new Error('无效工作区编号');return String(value);};
const exists=(file:string)=>{try{return lstatSync(file);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}};
function directory(file:string){
  mkdirSync(file,{recursive:true});
  const info=lstatSync(file);
  if(info.isSymbolicLink()||!info.isDirectory())throw new Error('工作区目录不能是链接或特殊文件');
}
function layout(root:string):1|2 {
  const info=exists(root);
  if(!info)return 2;
  if(info.isSymbolicLink()||!info.isDirectory())throw new Error('无效任务工作区');
  const manifest=path.join(root,MANIFEST),saved=exists(manifest);
  if(saved){
    if(!saved.isFile()||saved.isSymbolicLink()||saved.nlink!==1)throw new Error('无效工作区布局记录');
    const version=JSON.parse(readFileSync(manifest,'utf8')).version;
    if(version!==1&&version!==2)throw new Error('不支持的工作区布局版本');
    return version;
  }
  // Existing tasks keep their cwd and every persisted absolute reference.
  return readdirSync(root).length?1:2;
}
export type TaskWorkspaceScope={role:string;intentID?:number;phase?:string};
function segments(scope:TaskWorkspaceScope,version:1|2):string[] {
  if(scope.intentID!==undefined)return version===1?[`i${id(scope.intentID)}`]:['workspaces','workers',id(scope.intentID)];
  if(scope.phase&&!/^[a-z][a-z0-9_-]*$/.test(scope.phase))throw new Error('无效工作区阶段');
  if(version===1)return scope.role==='goals'&&scope.phase?['goals',scope.phase]:[];
  const role=scope.role==='mainagent'?'main':scope.role;
  if(!['planner','main','goals'].includes(role))throw new Error('无效任务工作区角色');
  return ['workspaces',role,...(role==='goals'?[scope.phase??'setup']:[])];
}
/** Read-only resolver for file tracking and recovery; does not create directories. */
export function taskWorkspacePath(dataDir:string,taskID:number,scope:TaskWorkspaceScope):string {
  const root=path.resolve(dataDir,'tasks',id(taskID));
  return path.join(root,...segments(scope,layout(root)));
}
/** New tasks opt in once. No automatic relocation of live or archived workspaces. */
export function ensureTaskWorkspace(dataDir:string,taskID:number,scope:TaskWorkspaceScope):string {
  const tasks=path.resolve(dataDir,'tasks');directory(tasks);
  const root=path.join(tasks,id(taskID)),version=layout(root);
  directory(root);
  try{writeFileSync(path.join(root,MANIFEST),JSON.stringify({version})+'\n',{flag:'wx',mode:0o600});}
  catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  const selected=layout(root);
  let cwd=root;
  for(const part of segments(scope,selected)){cwd=path.join(cwd,part);directory(cwd);}
  if(selected===2)for(const name of ['scripts','outputs','tmp'])directory(path.join(cwd,name));
  return cwd;
}

/** Interpret both generations for browsing, authorization, cleanup and write tracking. */
export function taskFileScope(relative:string):{intentID?:string;temporary:boolean;valid:boolean} {
  const parts=relative.split('/');
  let rest=parts,intentID:string|undefined;
  const old=/^i([1-9]\d*)$/.exec(parts[0]??'');
  if(old){intentID=old[1];rest=parts.slice(1);}
  else if(parts[0]==='workspaces'){
    if(parts.length===1)return {temporary:false,valid:true};
    if(parts[1]==='workers'){
      if(parts.length===2)return {temporary:false,valid:true};
      if(!/^[1-9]\d*$/.test(parts[2]??''))return {temporary:false,valid:false};
      intentID=parts[2];rest=parts.slice(3);
    }else if(['planner','main','goals'].includes(parts[1]??''))rest=parts.slice(parts[1]==='goals'?3:2);
    else return {temporary:false,valid:false};
  }else if(parts[0]==='goals')rest=parts.slice(2);
  return {intentID,temporary:rest.length>1&&['tmp','.tmp','temp'].includes(rest[0]??''),valid:true};
}

/** Prune scripts/outputs during cleanup; only traverse scope ancestors or temp trees. */
export function canContainTaskTemporary(relative:string):boolean {
  return relative===''||/^i[1-9]\d*$/.test(relative)||
    /^(?:workspaces(?:\/(?:workers(?:\/[1-9]\d*)?|planner|main|goals(?:\/[a-z][a-z0-9_-]*)?))?|goals(?:\/[a-z][a-z0-9_-]*)?)$/.test(relative)||
    taskFileScope(relative+'/__cleanup_file__').temporary;
}
