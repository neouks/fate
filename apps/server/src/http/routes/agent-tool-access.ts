import type {FastifyInstance} from 'fastify';
import type {Database} from '../../db/index.js';
import {builtinDefinitions,effectiveToolState,previewRoleTools} from '../../agent/tool-catalog.js';
import {effectiveToolDescription} from '../../agent/tool-descriptions.js';
import {toolIdentity} from '../../agent/tool-registry.js';
import {roleSupportsMcp} from '../../agent/resource-policy.js';

import {mcpAccess} from '../../agent/mcp-access.js';
import {agentSkillAccess} from '../../agent/skill-access.js';
import {loadBoundSkills,skillNameOK} from '../../agent/skill-files.js';

const fail=(statusCode:number,message:string)=>Object.assign(new Error(message),{statusCode});

/** The authorization editor reads the same bindings and role preview as the runner. */
export async function readAgentToolAccess(db:Database,key:string,skillsRoot?:string){
 const agent=await db.platform().getAgentByKey(key);
 if(!agent)throw fail(404,'Agent 不存在');
 const [preview,rows,servers,visibility,cached,skills]=await Promise.all([
  previewRoleTools(db,key),db.query('SELECT key,description,agents,enabled,kind,registration_id FROM tools ORDER BY key'),
  db.query('SELECT id,name,enabled FROM mcp_servers ORDER BY name,id'),
  db.query<{resource_id:string;mcp_tool_name:string;enabled:boolean}>("SELECT resource_id,mcp_tool_name,enabled FROM agent_visibility WHERE agent_id=$1 AND resource_kind='mcp'",[agent.id]),
  db.query('SELECT server_id,tool_name,description FROM mcp_tools_cache ORDER BY server_id,tool_name'),
  agentSkillAccess(db,agent.id,agent.enabled,skillsRoot),
 ]);
 const definitions=builtinDefinitions(db);
 return {agent:{key:agent.key,name:agent.name,enabled:agent.enabled},capabilities:{interactive_shell:agent.interactiveShell},tools:rows.rows.flatMap(row=>{
  const name=String(row.key),kind=String(row.kind),identity=toolIdentity(name,kind);
  if(['retired','unsupported'].includes(identity.implementation_status))return [];
  const state=effectiveToolState({...row,key:name,kind},preview),definition=definitions.get(name);
  return [{key:name,kind,source:identity.source,registration_id:String(row.registration_id),
   description:kind==='builtin'&&definition?effectiveToolDescription(name,definition.description,row.description).description:String(row.description??''),
   bound:state.configured_bound,enabled:row.enabled===true,available:state.status==='resident',reason:state.status==='unavailable'?state.reason:undefined}];
 }),skills,mcp:servers.rows.map(server=>{
  const id=Number(server.id),bindings=visibility.rows.filter(v=>Number(v.resource_id)===id);
  const access=mcpAccess(bindings);
  const {mode,scope}=access;
  const known=cached.rows.filter(t=>Number(t.server_id)===id);
  const names=[...new Set([...known.map(t=>String(t.tool_name)),...bindings.map(v=>String(v.mcp_tool_name)).filter(Boolean)])].sort();
  return {id,name:String(server.name),enabled:server.enabled===true,mode,scope,supported:roleSupportsMcp(key),
   tools:names.map(name=>{const bound=access.bound(name);
    return {name,description:String(known.find(t=>t.tool_name===name)?.description??''),bound,
     available:bound&&server.enabled===true&&agent.enabled&&roleSupportsMcp(key)&&known.some(t=>t.tool_name===name),cached:known.some(t=>t.tool_name===name)};})};
 })};
}

/** Apply one validated operation inside the batch transaction. */
async function applyAccessChange(tx:Database,key:string,agentID:unknown,value:unknown,skillsRoot?:string){
 if(!value||typeof value!=='object'||Array.isArray(value))throw fail(400,'请求体必须为对象');
 const b=value as Record<string,unknown>;
 if(!['tool','mcp','mcp_tool','capability','skill'].includes(String(b.kind)))throw fail(400,'无效授权类型');
 if(b.kind!=='mcp'&&typeof b.enabled!=='boolean')throw fail(400,'enabled 必须为布尔值');
  if(b.kind==='skill'){
   if(typeof b.name!=='string'||!skillNameOK(b.name))throw fail(400,'无效 Skill 名称');
   if(b.enabled&&(!skillsRoot||!loadBoundSkills(skillsRoot,[b.name]).skills.length))throw fail(409,'Skill 不存在或无法加载，请先修复 Skill 文件');
   await tx.query(`INSERT INTO agent_skill_visibility(agent_id,skill_name,enabled) VALUES($1,$2,$3)
    ON CONFLICT(agent_id,skill_name) DO UPDATE SET enabled=EXCLUDED.enabled`,[agentID,b.name,b.enabled]);
   return;
  }
  if(b.kind==='capability'){
   if(b.key!=='interactive_shell')throw fail(400,'无效工具能力开关');
   await tx.query(`UPDATE agents SET ${b.key}=$2 WHERE id=$1`,[agentID,b.enabled]);
   return;
  }
  if(b.kind==='tool'){
   if(typeof b.key!=='string'||typeof b.registration_id!=='string')throw fail(400,'缺少工具标识，请刷新后重试');
   const tool=(await tx.query('SELECT kind,registration_id FROM tools WHERE key=$1 FOR UPDATE',[b.key])).rows[0];
   if(!tool)throw fail(404,'工具不存在');
   if(tool.registration_id!==b.registration_id)throw fail(409,'工具已重新创建，请刷新后重试');
   if(b.enabled&&['retired','unsupported'].includes(toolIdentity(b.key,String(tool.kind)).implementation_status))throw fail(400,'此工具不可授权');
   await tx.query(`UPDATE tools SET agents=CASE WHEN $3 THEN CASE WHEN agents ? $2 THEN agents ELSE agents||jsonb_build_array($2::text) END ELSE agents-$2::text END WHERE key=$1`,[b.key,key,b.enabled]);
   return;
  }
  if(typeof b.server_id!=='number'||!Number.isSafeInteger(b.server_id)||b.server_id<=0)throw fail(400,'server_id 必须为正整数');
  if(!(await tx.query('SELECT id FROM mcp_servers WHERE id=$1 FOR SHARE',[b.server_id])).rowCount)throw fail(404,'MCP 服务不存在');
  if(!roleSupportsMcp(key)&&(b.kind==='mcp'?b.mode!=='none':b.enabled))throw fail(400,'此角色不支持 MCP');
  if(b.kind==='mcp'){
   if(!['none','all','selected'].includes(String(b.mode)))throw fail(400,'无效 MCP 授权范围');
   const known=(await tx.query('SELECT tool_name FROM mcp_tools_cache WHERE server_id=$1',[b.server_id])).rows;
   if(b.mode==='selected'&&!known.length)throw fail(400,'请先在 MCP 设置刷新工具目录，再选择指定工具');
   const prior=(await tx.query("SELECT mcp_tool_name,enabled FROM agent_visibility WHERE agent_id=$1 AND resource_kind='mcp' AND resource_id=$2",[agentID,b.server_id])).rows;
   const all=prior.find(v=>v.mcp_tool_name==='')?.enabled===true;
   const blocked=prior.find(v=>v.mcp_tool_name==='')?.enabled===false;
   await tx.query("DELETE FROM agent_visibility WHERE agent_id=$1 AND resource_kind='mcp' AND resource_id=$2",[agentID,b.server_id]);
   if(b.mode==='all')await tx.query("INSERT INTO agent_visibility(agent_id,resource_kind,resource_id,mcp_tool_name,enabled) VALUES($1,'mcp',$2,'',true)",[agentID,b.server_id]);
   if(b.mode==='selected')for(const {tool_name:name} of known){
    const allowed=!blocked&&(prior.find(v=>v.mcp_tool_name===name)?.enabled??all)===true;
    await tx.query("INSERT INTO agent_visibility(agent_id,resource_kind,resource_id,mcp_tool_name,enabled) VALUES($1,'mcp',$2,$3,$4)",[agentID,b.server_id,name,allowed]);
   }
   return;
  }
  if(typeof b.tool!=='string'||!b.tool.trim())throw fail(400,'缺少 MCP 工具名称');
  const known=await tx.query('SELECT 1 FROM mcp_tools_cache WHERE server_id=$1 AND tool_name=$2',[b.server_id,b.tool]);
  if(b.enabled&&!known.rowCount)throw fail(409,'工具不在当前缓存目录，请先刷新 MCP 工具');
  const service=(await tx.query("SELECT enabled FROM agent_visibility WHERE agent_id=$1 AND resource_kind='mcp' AND resource_id=$2 AND mcp_tool_name=''",[agentID,b.server_id])).rows[0];
  if(b.enabled&&service?.enabled===false)await tx.query("DELETE FROM agent_visibility WHERE agent_id=$1 AND resource_kind='mcp' AND resource_id=$2 AND mcp_tool_name=''",[agentID,b.server_id]);
  await tx.query(`INSERT INTO agent_visibility(agent_id,resource_kind,resource_id,mcp_tool_name,enabled) VALUES($1,'mcp',$2,$3,$4)
   ON CONFLICT(agent_id,resource_kind,resource_id,mcp_tool_name) DO UPDATE SET enabled=EXCLUDED.enabled`,[agentID,b.server_id,b.tool,b.enabled]);
}

/** A group selection commits in full or rolls back; other Agents are never replaced. */
export async function updateAgentToolAccess(db:Database,key:string,value:unknown,skillsRoot?:string){
 const changes=(value as {changes?:unknown}|null)?.changes;
 if(!Array.isArray(changes)||changes.length<1||changes.length>1000)throw fail(400,'changes 必须包含 1–1000 项授权变更');
 await db.transaction(async tx=>{
  const agent=(await tx.query('SELECT id FROM agents WHERE key=$1 FOR UPDATE',[key])).rows[0];
  if(!agent)throw fail(404,'Agent 不存在');
  // Stable lock order prevents two Agents bulk-editing shared tools from deadlocking.
  const keys=[...new Set(changes.filter(c=>c?.kind==='tool'&&typeof c.key==='string').map(c=>c.key))].sort();
  if(keys.length)await tx.query('SELECT key FROM tools WHERE key=ANY($1::text[]) ORDER BY key FOR UPDATE',[keys]);
  for(const change of changes)await applyAccessChange(tx,key,agent.id,change,skillsRoot);
 });
}

/** Compatibility for old clients; revocations remain explicit so seeding cannot restore them. */
export async function replaceAgentSkills(db:Database,key:string,names:unknown,skillsRoot:string){
 if(!Array.isArray(names)||names.length>1000||names.some(n=>typeof n!=='string'||!skillNameOK(n)))throw fail(400,'skill 必须为有效名称数组');
 await db.transaction(async tx=>{
  const agent=(await tx.query('SELECT id FROM agents WHERE key=$1 FOR UPDATE',[key])).rows[0];
  if(!agent)throw fail(404,'Agent 不存在');
  await tx.query('UPDATE agent_skill_visibility SET enabled=false WHERE agent_id=$1',[agent.id]);
  for(const name of new Set(names))await applyAccessChange(tx,key,agent.id,{kind:'skill',name,enabled:true},skillsRoot);
 });
}

export function registerAgentToolAccessRoutes(app:FastifyInstance){
 app.get('/api/agents/:key/tool-access',req=>readAgentToolAccess(app.db,(req.params as {key:string}).key,app.skillsRoot));
 app.patch('/api/agents/:key/tool-access',async req=>{
  const key=(req.params as {key:string}).key;
  await updateAgentToolAccess(app.db,key,req.body,app.skillsRoot);
  return {ok:true};
 });
}
