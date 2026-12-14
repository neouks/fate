import {validateReviewConfig,type ReviewConfig} from './command-review.js';
import {runInNewContext} from 'node:vm';

export type GateScope = 'arguments' | 'command' | 'sql' | 'http' | 'tool';
export interface GateRule {
  id: string; name: string; enabled: boolean; priority: number;
  scope: GateScope; tool: string; match: 'contains' | 'regex'; pattern: string; reason: string;
}
export interface GateConfig {enabled: boolean; disabledBuiltins: string[]; rules: GateRule[];review?: ReviewConfig;}
export interface GateInput {toolName: string; args: Record<string, unknown>;}
export interface GateMatch {id: string; name: string; reason: string; scope: GateScope;technical?:boolean;}
export const DEFAULT_GATE_CONFIG: GateConfig = {enabled:true, disabledBuiltins:[], rules:[]};
export const BUILTIN_GATE_RULES = [
  {id:'interactive-input',name:'交互终端分段输入',priority:140,scope:'tool' as const,
    reason:'禁止向交互终端追加输入，防止把危险命令拆成多次调用；请使用可完整检查的 bash 命令。'},
  {id:'destructive-command',name:'危险系统命令',priority:130,scope:'command' as const,
    reason:'阻止递归删除、格式化、磁盘覆盖、关机重启及 fork bomb。'},
  {id:'destructive-sql',name:'写入与结构变更 SQL',priority:120,scope:'sql' as const,
    reason:'阻止 DELETE、CREATE、DROP、TRUNCATE、INSERT、UPDATE、ALTER、GRANT、REVOKE 与 MERGE。'},
  {id:'destructive-script',name:'危险脚本操作',priority:110,scope:'command' as const,
    reason:'阻止常见 Python/JavaScript 文件树删除、文件删除及动态代码解码执行。'},
  {id:'destructive-nosql',name:'非关系数据库清空',priority:120,scope:'command' as const,
    reason:'阻止 MongoDB 删除库或集合，以及 Redis FLUSHALL / FLUSHDB。'},
  {id:'destructive-endpoint',name:'删除与清空接口',priority:115,scope:'http' as const,
    reason:'阻止通过任意 HTTP 方法调用明确删除、清空和销毁类接口。'},
  {id:'denial-of-service',name:'拒绝服务与洪泛',priority:105,scope:'command' as const,
    reason:'阻止明确的 flood、fork bomb 与无节制压力攻击。'},
  {id:'write-http',name:'HTTP 写请求',priority:100,scope:'http' as const,
    reason:'阻止显式 DELETE、PUT、PATCH 请求；POST 需按业务路径另设自定义规则。'},
];
const scopes: GateScope[] = ['arguments','command','sql','http','tool'];
const invalid=(message:string)=>Object.assign(new Error(message),{statusCode:400});
export function validateGateConfig(value:unknown):GateConfig {
  if(!value||typeof value!=='object'||Array.isArray(value))throw invalid('门禁配置必须为对象');
  const v=value as Record<string,unknown>;
  if(typeof v.enabled!=='boolean'||!Array.isArray(v.disabledBuiltins)||!Array.isArray(v.rules)||v.rules.length>100)
    throw invalid('请提供门禁开关、内置规则开关和最多 100 条自定义规则');
  const known=new Set(BUILTIN_GATE_RULES.map(r=>r.id));
  if(v.disabledBuiltins.some(id=>typeof id!=='string'||!known.has(id)))throw invalid('无效内置规则');
  const ids=new Set<string>();
  const rules=v.rules.map(raw=>{
    if(!raw||typeof raw!=='object'||Array.isArray(raw))throw invalid('规则必须为对象');
    const r=raw as GateRule;
    if(typeof r.id!=='string'||!/^custom-[a-zA-Z0-9_-]{1,80}$/.test(r.id)||ids.has(r.id))throw invalid('规则 ID 无效或重复');
    ids.add(r.id);
    for(const [key,max] of [['name',100],['pattern',500],['reason',500],['tool',200]] as const)
      if(typeof r[key]!=='string'||!r[key].trim()||r[key].length>max)throw invalid(`规则 ${key} 不能为空或超出长度限制`);
    if(typeof r.enabled!=='boolean'||!Number.isInteger(r.priority)||r.priority<0||r.priority>1000||!scopes.includes(r.scope)||!['contains','regex'].includes(r.match))
      throw invalid('规则开关、优先级、作用范围或匹配方式无效');
    if(!/^[\w*.:/-]+$/.test(r.tool))throw invalid('工具范围只支持名称与 * 通配符');
    if(r.match==='regex')try{new RegExp(r.pattern,'iu');}catch{throw invalid(`规则「${r.name}」的正则表达式无效`);}
    return {id:r.id,name:r.name.trim(),enabled:r.enabled,priority:r.priority,scope:r.scope,tool:r.tool,
      match:r.match,pattern:r.pattern,reason:r.reason.trim()};
  });
  let review:ReviewConfig;try{review=validateReviewConfig(v.review);}catch(error){throw invalid((error as Error).message);}
  return {enabled:v.enabled,disabledBuiltins:[...new Set(v.disabledBuiltins as string[])],rules,review};
}

const MAX_TEXT=512*1024;
const EXECUTION_TOOL=/^(bash|shell_open|shell_send|codemode)$|mcp__|exec|command|script|query|sql|request|http|fetch/i;
const INTERNAL_TEXT_TOOLS=new Set(['record_fact','report_finding','context_get','read_tool_output','read_attachment','read','write','edit','grep','find','ls','ask_user','todo_write']);
/** Decode common transport encodings, never evaluate user supplied code. */
export function normalizeGateText(text:string):string {
  let current=text.normalize('NFKC');
  for(let i=0;i<3;i++){
    let next=current.replace(/\\\r?\n/g,'').replace(/\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2}))/gi,(_,a,b,c)=>{
      const point=parseInt(a??b??c,16);return point<=0x10ffff?String.fromCodePoint(point):' ';
    }).replace(/\/\*[\s\S]*?\*\//g,' ');
    next=next.replace(/(?:%[0-9a-f]{2})+/gi,part=>{try{return decodeURIComponent(part);}catch{return part;}});
    if(next===current)break;current=next;
  }
  return current;
}
export function collectGateInput(input:GateInput):Record<GateScope,string> {
  const all:string[]=[],commands:string[]=[],sql:string[]=[],http:string[]=[];
  let bytes=0,nodes=0;
  const execution=EXECUTION_TOOL.test(input.toolName),internal=INTERNAL_TEXT_TOOLS.has(input.toolName);
  function visit(value:unknown,key:string,depth:number){
    if(++nodes>10000||depth>20)throw new Error('工具参数层级或数量超过门禁检查上限');
    if(typeof value==='string'){
      bytes+=Buffer.byteLength(value);if(bytes>MAX_TEXT)throw new Error('工具参数超过门禁检查上限（512 KiB）');
      all.push(`${key}: ${value}`);
      if(!internal&&(/command|script|code|input|chars|stdin/i.test(key)||execution))commands.push(value);
      if(!internal&&(/query|sql|statement|command|script|code/i.test(key)||execution))sql.push(value);
      if(!internal&&(/url|uri|method|body|request|command|script|code/i.test(key)||execution))http.push(`${key}: ${value}`);
    }else if(value&&typeof value==='object')for(const [k,v]of Object.entries(value))visit(v,k,depth+1);
  }
  visit(input.args,'',0);
  return {arguments:normalizeGateText(all.join('\n')),command:normalizeGateText(commands.join('\n')),
    sql:normalizeGateText(sql.join('\n')),http:normalizeGateText(http.join('\n')),tool:input.toolName};
}
function builtinMatch(id:string,parts:Record<GateScope,string>):boolean {
  if(id==='interactive-input')return parts.tool==='shell_send';
  if(id==='destructive-sql' && /^mcp__/i.test(parts.tool) && /postgres|mysql|sqlite|sqlserver|database|supabase|__db__/i.test(parts.tool) &&
    /__(?:delete|create|drop|truncate|insert|update|alter|grant|revoke|merge)(?:_|$)/i.test(parts.tool))return true;
  // Strip shell quoting/escapes for matching only. The actual command is untouched.
  const command=parts.command.replace(/["'`\\]/g,'');
  if(id==='destructive-command')return /(?:^|[\s;|&(/])(?:\S*\/)?rm\s+(?:(?:--[^\s;|&]+|-[a-zA-Z]+)\s+)*?(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b/.test(command)||
    /\b(?:mkfs(?:\.\w+)?|shutdown|reboot|poweroff|halt)\b/i.test(command)||
    /\bdd\s[^\n;]*\bof\s*=\s*\/dev\//i.test(command)||
    /\b(?:remove-item|del|rmdir|rd)\b[^\n;]*(?:-recurse|\/s\b)/i.test(command)||
    /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/.test(command);
  if(id==='destructive-sql')return /\b(?:delete\s+(?:[a-z_][\w.]*\s+)?from\s+[\w"`\[]|drop\s+(?:table|database|schema|view|index|user|role|function|procedure)\b|truncate\s+(?:table\s+)?[\w"`\[]|create\s+(?:(?:or\s+replace|temporary|temp|unique)\s+)*(?:table|database|schema|view|index|user|role|function|procedure|trigger|extension)\b|insert\s+into\b|update\s+[\s\S]{1,200}?\s+set\b|alter\s+(?:table|database|schema|view|user|role)\b|grant\s+|revoke\s+|merge\s+into\b)/i.test(parts.sql);
  if(id==='destructive-nosql')return /\.(?:dropDatabase|dropCollection|drop)\s*\(|\b(?:FLUSHALL|FLUSHDB)\b/i.test(parts.command);
  if(id==='destructive-endpoint')return /\/(?:delete|remove|erase|destroy|truncate|purge|wipe|flush|clear|drop|factory[-_]reset|reset[-_]all)(?:[-_][\w-]+|All)?(?:[/?#"'\s]|$)/i.test(parts.http);
  if(id==='denial-of-service')return /\b(?:hping3|nping)\b[^\n]*(?:--flood|--rate\s+(?:[1-9]\d{4,}))|\b(?:slowloris|slowhttptest)\b/i.test(command);
  if(id==='destructive-script')return /\b(?:shutil\s*\.\s*rmtree|os\s*\.\s*(?:remove|unlink|rmdir)|(?:fs|fsPromises)\s*\.\s*(?:rm|rmdir|unlink)(?:Sync)?)\s*\(/i.test(parts.command)||
    /\b(?:eval|exec)\s*\([^\n]*(?:base64|b64decode|fromCharCode|atob|fromhex)|\bbase64\b[^\n]*(?:--decode|-d)\b[^\n]*\|\s*(?:ba)?sh\b|\b(?:powershell|pwsh)\b[^\n]*-(?:enc|encodedcommand)\b/i.test(command);
  if(id==='write-http')return /(?:\bmethod\s*[:=]\s*["']?|(?:-X|--request)\s+["']?|\brequests\.|\bhttp\.)(?:DELETE|PUT|PATCH)\b/i.test(parts.http);
  return false;
}
export function evaluateGate(config:GateConfig,input:GateInput):GateMatch|undefined {
  if(!config.enabled)return;
  let parts:Record<GateScope,string>;
  try{parts=collectGateInput(input);}catch(error){return {id:'inspection-limit',technical:true,name:'参数检查上限',scope:'arguments',reason:(error as Error).message};}
  const candidates=[...BUILTIN_GATE_RULES.filter(r=>!config.disabledBuiltins.includes(r.id)),...config.rules.filter(r=>r.enabled)]
    .sort((a,b)=>b.priority-a.priority||a.id.localeCompare(b.id));
  for(const rule of candidates){
    let matched=false;
    if('pattern' in rule){
      const toolPattern='^'+rule.tool.split('*').map(part=>part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('.*')+'$';
      if(!new RegExp(toolPattern,'iu').test(input.toolName))continue;
      if(rule.match==='contains')matched=parts[rule.scope].toLocaleLowerCase().includes(normalizeGateText(rule.pattern).toLocaleLowerCase());
      else try{
        // Custom regexes cannot monopolize the server event loop (e.g. (a+)+$).
        matched=runInNewContext('new RegExp(pattern,"iu").test(text)',{pattern:rule.pattern,text:parts[rule.scope]},
          {timeout:25,contextCodeGeneration:{strings:false,wasm:false}})===true;
      }catch{return {id:rule.id,technical:true,name:rule.name,scope:rule.scope,reason:'规则匹配超时或失败，本次调用未执行；请修改该规则'};}
    }else matched=builtinMatch(rule.id,parts);
    if(matched)return {id:rule.id,name:rule.name,scope:rule.scope,reason:rule.reason};
  }
}
