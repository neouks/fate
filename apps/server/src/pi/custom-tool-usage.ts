import path from 'node:path';
import os from 'node:os';

export type CustomToolIdentity = {registration_id:string;key:string;tool_path?:string};
export type CustomToolCall = {registration_id:string;name:string;via:'direct'|'command'};

/** Parse literal shell words only. Never execute substitutions or count a path
 * merely printed, read, downloaded or mentioned in a comment. Dynamic shell
 * programs need process telemetry and are deliberately left unattributed. */
function commandWords(command:string):string[][] {
 const commands:string[][]=[];
 let words:string[]=[],word='',quote='',started=false;
 const flushWord=()=>{if(started)words.push(word);word='';started=false;};
 const flushCommand=()=>{flushWord();if(words.length)commands.push(words);words=[];};
 for(let i=0;i<command.length;i++){
  const c=command[i]!;
  if(quote!=="'"&&c==='$'){
   if(command[i+1]==='(')return [];
   // Unknown expansion stays within this word. A later echo of the exit
   // status must not hide an earlier literal executable in the request.
   word+='\0';started=true;
   if(command[i+1]==='{'){
    const end=command.indexOf('}',i+2);if(end<0)return [];
    if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(command.slice(i+2,end)))return [];
    i=end;
   }
   continue;
  }
  if(c==='\\'&&quote!=="'"){
   const next=command[++i];if(next===undefined)return [];
   if(next!=='\n'){word+=next;started=true;}continue;
  }
  if(quote){if(c===quote)quote='';else {if(quote==='"'&&c==='`')return [];word+=c;}continue;}
  if(c==='"'||c==="'"){quote=c;started=true;continue;}
  if(c==='`'||c==='<'||c==='('||c===')'||c==='{'||c==='}')return [];
  if(c==='#'&&!started){while(i<command.length&&command[i]!=='\n')i++;flushCommand();continue;}
  if(c===';'||c==='\n'||c==='|'||c==='&'){flushCommand();continue;}
  if(/\s/.test(c)){flushWord();continue;}
  word+=c;started=true;
 }
 if(quote)return [];
 flushCommand();return commands;
}
function absoluteFile(file:string,cwd?:string):string|undefined {
 if(/^(?:[A-Za-z]:[\\/]|\\\\)/.test(file))return path.win32.normalize(file).toLowerCase();
 if(file.startsWith('~/'))return absoluteFile(path.join(os.homedir(),file.slice(2)));
 if(path.posix.isAbsolute(file))return path.posix.normalize(file);
 if(cwd&&(file.includes('/')||file.includes('\\'))){
  if(/^(?:[A-Za-z]:[\\/]|\\\\)/.test(cwd))return path.win32.resolve(cwd,file).toLowerCase();
  return path.posix.resolve(cwd,file);
 }
}
function executableFile(words:string[]):string|undefined {
 let index=0;
 while(/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]??''))index++;
 if(words[index]==='exec')index++;
 const command=words[index];if(!command)return;
 const base=command.replace(/\\/g,'/').split('/').at(-1)!.toLowerCase();
 if(/^java(?:\.exe)?$/.test(base)){
  const jar=words.indexOf('-jar',index+1);
  return jar<0||words.slice(index+1,jar).some(value=>!value.startsWith('-'))?undefined:words[jar+1];
 }
 if(/^(?:python(?:\d+(?:\.\d+)?)?|node|bash|sh|zsh|ruby|perl)(?:\.exe)?$/.test(base)){
  // -c/-e/-m and shell wrappers contain programs, not a literal script path.
  const script=words[index+1];return script&&!script.startsWith('-')?script:undefined;
 }
 return command;
}
export function classifyCustomToolCalls(tool:string,args:unknown,catalog:readonly CustomToolIdentity[],cwd?:string):CustomToolCall[] {
 const direct=catalog.find(item=>item.key===tool);
 if(direct)return [{registration_id:direct.registration_id,name:direct.key,via:'direct'}];
 if(!['bash','shell_open'].includes(tool)||!args||typeof args!=='object')return [];
 const command=(args as {command?:unknown}).command;if(typeof command!=='string')return [];
 const files=new Set<string>();
 let directory=cwd;
 for(const words of commandWords(command)){
  if(words[0]==='cd'){
   directory=words.length===2&&!words[1]!.includes('\0')?absoluteFile(words[1]!,directory):undefined;
   continue;
  }
  const executable=executableFile(words);
  const file=executable?absoluteFile(executable,directory):undefined;
  if(file)files.add(file);
 }
 return catalog.filter(item=>{
  const file=item.tool_path?absoluteFile(item.tool_path):undefined;
  return file!==undefined&&files.has(file);
 })
  .map(item=>({registration_id:item.registration_id,name:item.key,via:'command'}));
}
