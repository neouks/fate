import {lstatSync,mkdirSync} from 'node:fs';
import path from 'node:path';

const id=(value:number)=>{if(!Number.isSafeInteger(value)||value<1)throw new Error('无效工作区编号');return String(value);};
function directory(file:string){
  mkdirSync(file,{recursive:true});
  const info=lstatSync(file);
  if(info.isSymbolicLink()||!info.isDirectory())throw new Error('工作区目录不能是链接或特殊文件');
}
export type TaskWorkspaceScope={role:string;intentID?:number;phase?:string};
function segments(scope:TaskWorkspaceScope):string[] {
  if(scope.intentID!==undefined)return ['workspaces','workers',id(scope.intentID)];
  if(scope.phase&&!/^[a-z][a-z0-9_-]*$/.test(scope.phase))throw new Error('无效工作区阶段');
  const role=scope.role==='mainagent'?'main':scope.role;
  if(!['planner','main','goals'].includes(role))throw new Error('无效任务工作区角色');
  return ['workspaces',role,...(role==='goals'?[scope.phase??'setup']:[])];
}
/** Read-only resolver for file tracking and recovery; does not create directories. */
export function taskWorkspacePath(dataDir:string,taskID:number,scope:TaskWorkspaceScope):string {
  const root=path.resolve(dataDir,'tasks',id(taskID));
  return path.join(root,...segments(scope));
}
/** Create only the current role-scoped task layout. */
export function ensureTaskWorkspace(dataDir:string,taskID:number,scope:TaskWorkspaceScope):string {
  const tasks=path.resolve(dataDir,'tasks');directory(tasks);
  const root=path.join(tasks,id(taskID));
  directory(root);
  let cwd=root;
  for(const part of segments(scope)){cwd=path.join(cwd,part);directory(cwd);}
  for(const name of ['scripts','outputs','tmp'])directory(path.join(cwd,name));
  return cwd;
}

/** Resolve ownership and temporary files within the current task layout. */
export function taskFileScope(relative:string):{intentID?:string;temporary:boolean;valid:boolean} {
  const parts=relative.split('/');
  if(parts[0]!=='workspaces')return {temporary:false,valid:false};
  if(parts.length===1)return {temporary:false,valid:true};
  let rest:string[],intentID:string|undefined;
  if(parts[1]==='workers'){
    if(parts.length===2)return {temporary:false,valid:true};
    if(!/^[1-9]\d*$/.test(parts[2]??''))return {temporary:false,valid:false};
    intentID=parts[2];rest=parts.slice(3);
  }else if(parts[1]==='goals'){
    if(parts.length===2)return {temporary:false,valid:true};
    if(!/^[a-z][a-z0-9_-]*$/.test(parts[2]??''))return {temporary:false,valid:false};
    rest=parts.slice(3);
  }else if(['planner','main'].includes(parts[1]??''))rest=parts.slice(2);
  else return {temporary:false,valid:false};
  return {intentID,temporary:rest.length>1&&['tmp','.tmp','temp'].includes(rest[0]??''),valid:true};
}

/** Prune scripts/outputs during cleanup; only traverse scope ancestors or temp trees. */
export function canContainTaskTemporary(relative:string):boolean {
  return relative===''||
    /^workspaces(?:\/(?:workers(?:\/[1-9]\d*)?|planner|main|goals(?:\/[a-z][a-z0-9_-]*)?))?$/.test(relative)||
    taskFileScope(relative+'/__cleanup_file__').temporary;
}
