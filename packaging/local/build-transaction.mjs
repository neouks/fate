import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,rmSync,realpathSync,lstatSync,unlinkSync,symlinkSync} from 'node:fs';
import path from 'node:path';
import {cp} from 'node:fs/promises';

function restoreLink(source,target){
  if(existsSync(source)||(()=>{try{return lstatSync(source).isSymbolicLink();}catch{return false;}})()){
    if(lstatSync(source).isSymbolicLink())unlinkSync(source);
    else rmSync(source,{recursive:true,force:true});
  }
  mkdirSync(path.dirname(source),{recursive:true});
  symlinkSync(target,source,process.platform==='win32'?'junction':'dir');
}

/** Recover an interrupted two-directory publish. Never touch databases or user files. */
export function recoverBuild(home) {
 const journal=path.join(home,'build','.publish.json');
 if(!existsSync(journal))return;
 const state=JSON.parse(readFileSync(journal,'utf8'));
 for(const item of state.items.slice().reverse()){
  const names={server:'dist',web:'out'};
  const expected=path.join(home,'build',String(item.kind),names[item.kind]??'invalid');
  if(names[item.kind]!==item.name||item.target!==expected||item.backup!==expected+'.previous')throw new Error('构建恢复记录无效，请检查 '+journal);
  if(state.committed){rmSync(item.backup,{recursive:true,force:true});continue;}
  if(existsSync(item.backup)){rmSync(item.target,{recursive:true,force:true});renameSync(item.backup,item.target);}
  else if(!item.existed)rmSync(item.target,{recursive:true,force:true});
 }
 rmSync(journal);
}

export function publishBuild(home,serverStage,webStage){
 recoverBuild(home);
 const journal=path.join(home,'build','.publish.json');
 const items=[['server','dist',serverStage],['web','out',webStage]].map(([kind,name,stage])=>{
  const target=path.join(home,'build',kind,name);return {kind,name,stage,target,backup:target+'.previous',existed:existsSync(target)};
 });
 for(const item of items){if(!existsSync(item.stage))throw new Error('缺少完整构建目录：'+item.stage);if(existsSync(item.backup))throw new Error('遗留构建备份需要检查：'+item.backup);}
 const state={items,committed:false};
 const save=()=>{writeFileSync(journal+'.tmp',JSON.stringify(state));renameSync(journal+'.tmp',journal);};
 mkdirSync(path.dirname(journal),{recursive:true});save();
 try{
  for(const item of items){mkdirSync(path.dirname(item.target),{recursive:true});if(item.existed)renameSync(item.target,item.backup);renameSync(item.stage,item.target);}
  state.committed=true;save();
 }catch(error){recoverBuild(home);throw error;}
 recoverBuild(home);
}

export function recoverWebOutput(root,home){
 const journal=path.join(home,'build','.web-staging.json');
 if(!existsSync(journal))return;
 const state=JSON.parse(readFileSync(journal,'utf8'));
 const source=path.join(root,'web','out'),live=path.join(home,'build','web','out');
 if(state.source!==source||state.live!==live)throw new Error('前端恢复记录与当前目录不一致：'+journal);
 restoreLink(source,live);rmSync(journal);
}

/** Next exports to web/out. Redirect only this source link while the old live
 * directory stays intact; recover the link even when Next replaces it. */
export async function stageWebOutput(root,home,stage,build){
 const source=path.join(root,'web','out'),live=path.join(home,'build','web','out');
 if(!lstatSync(source).isSymbolicLink()||realpathSync(source)!==realpathSync(live))throw new Error('前端输出目录未指向受管理的构建目录');
 const journal=path.join(home,'build','.web-staging.json');
 writeFileSync(journal+'.tmp',JSON.stringify({source,live}));renameSync(journal+'.tmp',journal);
 try{
  mkdirSync(stage,{recursive:true});unlinkSync(source);symlinkSync(stage,source,process.platform==='win32'?'junction':'dir');
  await build();
  if(!lstatSync(source).isSymbolicLink()){
   rmSync(stage,{recursive:true,force:true});
   try {renameSync(source,stage);}
   catch(error){
    if(error.code!=='EXDEV')throw error;
    // Next may replace the out junction. Copy only to the unpublished staging
    // directory. restoreLink below removes the temporary source output.
    await cp(source,stage,{recursive:true,force:false,errorOnExist:true});
   }
  }
  if(!existsSync(path.join(stage,'index.html'))||!existsSync(path.join(stage,'_next')))throw new Error('前端构建未生成完整静态文件');
 }finally{restoreLink(source,live);rmSync(journal,{force:true});}
}
