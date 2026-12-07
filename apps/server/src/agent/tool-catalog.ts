import {customToolUsageStats} from '../db/custom-tool-usage.js';
import {BASH_COMMAND_SCHEMA} from '../tools/custom-bash.js';
import {nativeToolNames,nativeToolDefinitions,nativeToolRejection} from './native-tools.js';
import {GOALS_STAGE_TOOLS,GOALS_STAGE_PROTOCOL} from './goals-policy.js';
import {effectiveToolDescription} from './tool-descriptions.js';
import {type ToolDefinition} from '@earendil-works/pi-coding-agent';
import { availableDomainTools } from '../tools/index.js';
import {runContext} from '../tools/context.js';
import {terminalToolDefinitions} from '../pi/terminal.js';
import {customWorkerTools} from '../tools/custom.js';
import {applyToolBindings,disabledBuiltinTools} from './tool-bindings.js';
import {toolIdentity,ACTIVE_ROLES} from './tool-registry.js';
import {prepareToolDeclarations} from './tool-declarations.js';
import {platformPolicy} from '../pi/platform-policy.js';
import {roleResources} from './resources.js';
import {skillDir} from '../config/index.js';
import os from 'node:os';
import path from 'node:path';
import type {Database} from '../db/index.js';
import {toolCallStats,emptyToolCallStats} from '../db/tool-call-stats.js';
const previewCwd=path.join(os.tmpdir(),'fate-tool-preview');
const native=()=>nativeToolDefinitions(previewCwd);
/** Constructors only: no model, MCP connection, terminal process, or domain action. */
export function roleDefinitions(db:Database,role:string,taskBound=true):ToolDefinition[]{
 const ctx=runContext(db,taskBound?1:0,taskBound?1:0,role as never,{...(role==='goals'&&taskBound?{goalsPhase:'combined' as const}:{}),hooks:{platform:{} as never}});
 return availableDomainTools(ctx);
}
export function builtinDefinitions(db:Database){
 const all=[...ACTIVE_ROLES.flatMap(role=>roleDefinitions(db,role)),...native(),...terminalToolDefinitions()];
 return new Map(all.map(t=>[t.name,t]));
}
export async function previewRoleTools(db:Database,role:string,taskBound=true){
 const agent=await db.platform().getAgentByKey(role);if(!agent)throw Object.assign(new Error('Agent 不存在'),{statusCode:404});
 const ctx=runContext(db,taskBound?1:0,taskBound?1:0,role as never);
 // Preview the current combined Goals phase; legacy Goals sessions may explicitly read files.
 const nativeNames=nativeToolNames(role,taskBound);
 const disabled=await disabledBuiltinTools(db,role);
 const domain=await applyToolBindings(db,role,roleDefinitions(db,role,taskBound));
 const custom=await customWorkerTools(ctx,previewCwd);
 const candidate=[...domain,...native().filter(t=>nativeNames.includes(t.name)&&!disabled.has(t.name)),...(agent.interactiveShell?terminalToolDefinitions():[]),...custom];
 const permitted=new Set((await applyToolBindings(db,role,candidate.map(t=>({name:t.name})))).map(t=>t.name));
 const bound=candidate.filter(t=>permitted.has(t.name)),policy=await platformPolicy(db,role),resources=await roleResources(db,role,skillDir());
 const loadout=await prepareToolDeclarations(db,role,{customTools:bound,toolAllowlist:bound.map(t=>t.name)});
 const definitions=new Map(loadout.customTools.map(t=>[t.name,t]));
 const initial=[...definitions.values()];
 const measure=(tools:ToolDefinition[])=>Buffer.byteLength(JSON.stringify(tools.map(t=>({name:t.name,description:t.description,parameters:t.parameters}))));
 return {role,enabled:agent.enabled!==false,interactive_shell:agent.interactiveShell===true,context_activation:{policy:'explicit-references-v1',task_context:'runtime_only'},stages:role==='goals'?Object.entries(GOALS_STAGE_TOOLS).filter(([phase])=>phase==='combined').map(([phase,names])=>({phase,resident:initial.filter(t=>(names as readonly string[]).includes(t.name)).map(t=>t.name),schema_bytes:measure(initial.filter(t=>(names as readonly string[]).includes(t.name))),protocol:GOALS_STAGE_PROTOCOL[phase as keyof typeof GOALS_STAGE_PROTOCOL],context:'同一会话提取约束、登记资产及保存目标；辅助工具按用户配置加载' })):undefined,scope:taskBound?'task_bound':'standalone',policy_version:'all-authorized-v1',platform_policy:policy,
  resident:initial.map(t=>t.name),
  schema_bytes:{before:measure(bound),resident:measure(initial),registered:measure([...definitions.values()])},
  mcp:{status:'not_connected',servers:resources.mcpEntries?.map(e=>e.name)??[],schema_counted:false},
  descriptions:Object.fromEntries([...definitions.values()].map(t=>[t.name,t.description])),
  schemas:Object.fromEntries([...definitions.values()].map(t=>[t.name,t.parameters]))};
}
/** A shared schema is valid only when every loaded role agrees. */
export function catalogSchema(name:string,roles:Array<{schemas:Record<string,unknown>}>,stored:unknown={}){
 const schemas=roles.map(r=>r.schemas[name]).filter(s=>s!==undefined);
 if(!schemas.length)return {schema:stored??{},schema_source:'unavailable'};
 const shared=schemas.every(s=>JSON.stringify(s)===JSON.stringify(schemas[0]));
 return {schema:shared?schemas[0]:{},schema_source:shared?'role':'role_specific'};
}
export function effectiveToolState(row:{key:string;kind?:string;enabled?:boolean;agents?:unknown}, role:{role:string;enabled?:boolean;interactive_shell?:boolean;scope:string;resident:string[]}) {
 const configured_bound=Array.isArray(row.agents)&&row.agents.includes(role.role);
 const unavailable=(reason:string)=>({configured_bound,status:'unavailable' as const,reason});
 if(row.enabled===false)return unavailable('工具已禁用');
 if(!configured_bound)return unavailable('未绑定此角色');
 if(role.enabled===false)return unavailable('角色已禁用');
 const rejection=nativeToolRejection(role.role,row.key,role.scope==='task_bound');
 if(rejection)return unavailable(rejection);
 const identity=toolIdentity(row.key,row.kind);
 if(['retired','unsupported'].includes(identity.implementation_status))return unavailable('工具已退役或尚未接入');
 if(row.key.startsWith('shell_')&&!role.interactive_shell)return unavailable('交互终端未启用');
 if(role.resident.includes(row.key))return {configured_bound,status:'resident' as const};
 if(identity.implementation_status==='compatibility')return unavailable('仅在旧会话或兼容引用需要时加载');
 return unavailable('当前会话缺少任务上下文、宿主支持或所需功能开关');
}
export async function catalogTools(db:Database){
 const definitions=builtinDefinitions(db),rows=(await db.query('SELECT key,registration_id::text,system,description,schema,agents,enabled,kind,exec,updated_at FROM tools ORDER BY key')).rows;
 const usage=await toolCallStats(db,rows.map(row=>String(row.key)));
 const customUsage=await customToolUsageStats(db);
 const roles:Awaited<ReturnType<typeof previewRoleTools>>[]=[];for(const {key:role} of await db.platform().listAgents())roles.push(await previewRoleTools(db,role));
 return {roles,tools:rows.filter(row=>!['retired','unsupported'].includes(toolIdentity(String(row.key),String(row.kind)).implementation_status)).map(row=>{
  const identity=toolIdentity(String(row.key),String(row.kind)),definition=definitions.get(String(row.key));
  const effective=Object.fromEntries(roles.map(role=>[role.role,effectiveToolState({...row,key:String(row.key),kind:String(row.kind)},role)]));
  const description=row.kind==='builtin'&&definition?effectiveToolDescription(String(row.key),definition.description,row.description):{description:row.description,source:'configuration'};
  return {...row,...identity,...emptyToolCallStats,...(row.system||row.kind==='builtin'?usage.get(String(row.key)):customUsage.get(String(row.registration_id))),
   usage_source:row.system||row.kind==='builtin'?'retained_activity':'custom_tool_ledger',usage_historical_complete:false,
   description:description.description,description_source:description.source,
   ...(row.kind==='builtin'?catalogSchema(String(row.key),roles,row.schema):{schema:row.kind==='bash'?BASH_COMMAND_SCHEMA:row.schema??{},schema_source:row.kind==='bash'?'builtin':'configuration'}),
   schema_read_only:row.kind==='builtin'||row.kind==='bash',agents:row.agents??[],effective,loading:Object.fromEntries(Object.entries(effective).filter(([,state])=>state.status!=='unavailable').map(([role,state])=>[role,state.status]))};
 })};
}
