import type {FastifyInstance} from 'fastify';
import type {Database} from '../../db/index.js';
import {builtinDefinitions,effectiveToolState,previewRoleTools} from '../../agent/tool-catalog.js';
import {effectiveToolDescription} from '../../agent/tool-descriptions.js';
import {toolIdentity} from '../../agent/tool-registry.js';
import {roleSupportsMcp} from '../../agent/resource-policy.js';

import {mcpAccess} from '../../agent/mcp-access.js';
import {agentSkillAccess} from '../../agent/skill-access.js';
import {loadBoundSkills,skillNameOK} from '../../agent/skill-files.js';
import {nativeToolRejection} from '../../agent/native-tools.js';
import {readdir} from 'node:fs/promises';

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

type Resource = {kind:'tool'|'mcp'|'skill';id:string};
type BindingScope = 'none' | 'all' | 'partial';
type ResourceBindingChange = {agent_id:string;previous:BindingScope;enabled:boolean};
type BindingAgent = {id:string;key:string;name:string;enabled:boolean};
const bindingAgentsSQL="SELECT id::text,key,name,enabled FROM agents WHERE key<>'retester'";

function parseResource({kind,id}:{kind:string;id:string}):Resource {
 if(kind==='tool'&&id)return {kind,id};
 if(kind==='skill'&&skillNameOK(id))return {kind,id};
 if(kind==='mcp'&&/^\d+$/.test(id)&&Number.isSafeInteger(Number(id))&&Number(id)>0)return {kind,id};
 throw fail(400,'无效资源标识');
}

async function resourceBindings(db:Database,resource:Resource,skillsRoot?:string,lock=false){
 const {kind,id}=resource;
 let registration_id:string|undefined, warning:string|undefined, unavailable:string|undefined;
 const scopes=new Map<string,BindingScope>();
 const mcpGrants=new Map<string,ReturnType<typeof mcpAccess>>();
 if(kind==='tool'){
  const tool=(await db.query<{kind:string;registration_id:string;agents:string[];enabled:boolean}>(
   'SELECT kind,registration_id,agents,enabled FROM tools WHERE key=$1'+(lock?' FOR UPDATE':''),[id],
  )).rows[0];
  if(!tool)throw fail(404,'工具不存在');
  registration_id=tool.registration_id;
  if(!tool.enabled)warning='工具已停用，启用后授权才会生效。';
  if(['retired','unsupported'].includes(toolIdentity(id,tool.kind).implementation_status))unavailable='此工具不可授权';
  for(const key of tool.agents)scopes.set(key,'all');
 }else if(kind==='mcp'){
  const server=(await db.query<{enabled:boolean}>('SELECT enabled FROM mcp_servers WHERE id=$1'+(lock?' FOR SHARE':''),[id])).rows[0];
  if(!server)throw fail(404,'MCP 服务不存在');
  if(!server.enabled)warning='MCP 服务已停用，启用后授权才会生效。';
  const rows=(await db.query<{key:string;mcp_tool_name:string;enabled:boolean}>(`SELECT a.key,v.mcp_tool_name,v.enabled
   FROM agent_visibility v JOIN agents a ON a.id=v.agent_id
   WHERE v.resource_kind='mcp' AND v.resource_id=$1`,[id])).rows;
  const grants=new Map<string,typeof rows>();
  for(const row of rows){
   const group=grants.get(row.key)??[];
   group.push(row);
   grants.set(row.key,group);
  }
  for(const [key,rows] of grants){
   const access=mcpAccess(rows);
   scopes.set(key,access.scope);
   mcpGrants.set(key,access);
  }
 }else{
  if(!skillsRoot||!loadBoundSkills(skillsRoot,[id]).skills.length)unavailable='Skill 文件不可用，请先修复文件';
  const rows=(await db.query<{key:string}>(`SELECT a.key FROM agent_skill_visibility v JOIN agents a ON a.id=v.agent_id
   WHERE v.skill_name=$1 AND v.enabled`,[id])).rows;
  for(const {key} of rows)scopes.set(key,'all');
 }
 return {
  registration_id,warning,mcpGrants,
  scope:(key:string):BindingScope=>scopes.get(key)??'none',
  unavailable:(key:string)=>unavailable??(kind==='mcp'&&!roleSupportsMcp(key)?'此角色不支持 MCP':
   kind==='tool'?nativeToolRejection(key,id):undefined),
 };
}

async function readResourceAccess(db:Database,resource:Resource,skillsRoot?:string){
 const [{rows},binding,tools]=await Promise.all([
  db.query<BindingAgent>(bindingAgentsSQL+' ORDER BY agents.id'),
  resourceBindings(db,resource,skillsRoot),
  resource.kind==='mcp'?db.query<{tool_name:string;description:string}>(
   'SELECT tool_name,description FROM mcp_tools_cache WHERE server_id=$1 ORDER BY tool_name',[resource.id],
  ).then(result=>result.rows):undefined,
 ]);
 return {registration_id:binding.registration_id,warning:binding.warning,
  mcp_tools:tools?.map(tool=>({name:tool.tool_name,description:tool.description})),
  agents:rows.map(agent=>({
  ...agent,scope:binding.scope(agent.key),unavailable:binding.unavailable(agent.key),
  mcp_tools:tools?.filter(tool=>binding.mcpGrants.get(agent.key)?.bound(tool.tool_name)).map(tool=>tool.tool_name),
 }))};
}

async function readBindingMatrix(db:Database,kind:Resource['kind'],skillsRoot?:string){
 const agents=(await db.query<BindingAgent>(bindingAgentsSQL+' ORDER BY agents.id')).rows;
 if(kind==='tool'){
  const {rows}=await db.query<{key:string;kind:string;registration_id:string;agents:string[];enabled:boolean;description:string}>(
   'SELECT key,kind,registration_id,agents,enabled,description FROM tools ORDER BY key',
  );
  return {agents,resources:rows.filter(row=>toolIdentity(row.key,row.kind).implementation_status==='active'&&
   !['fetch_content','get_search_content'].includes(row.key)).map(row=>({
   id:row.key,name:row.key,enabled:row.enabled,registration_id:row.registration_id,
   tool_kind:row.kind,description:row.description,
   grants:Object.fromEntries(agents.map(agent=>[agent.id,{scope:row.agents.includes(agent.key)?'all':'none',unavailable:nativeToolRejection(agent.key,row.key)}])),
  }))};
 }
 if(kind==='mcp'){
  const [servers,grants]=await Promise.all([
   db.query<{id:string;name:string;enabled:boolean}>('SELECT id::text,name,enabled FROM mcp_servers ORDER BY name'),
   db.query<{resource_id:string;agent_id:string;mcp_tool_name:string;enabled:boolean}>(
    "SELECT resource_id::text,agent_id::text,mcp_tool_name,enabled FROM agent_visibility WHERE resource_kind='mcp'",
   ),
  ]);
  const byAgentAndServer=new Map<string,typeof grants.rows>();
  for(const row of grants.rows){
   const key=`${row.resource_id}:${row.agent_id}`;
   const group=byAgentAndServer.get(key);
   if(group)group.push(row);
   else byAgentAndServer.set(key,[row]);
  }
  return {agents,resources:servers.rows.map(server=>({
   ...server,grants:Object.fromEntries(agents.map(agent=>[agent.id,{
    scope:mcpAccess(byAgentAndServer.get(`${server.id}:${agent.id}`)??[]).scope,
    unavailable:roleSupportsMcp(agent.key)?undefined:'此角色不支持 MCP',
   }])),
  }))};
 }
 async function installedSkills(){
  if(!skillsRoot)return [];
  try{return (await readdir(skillsRoot,{withFileTypes:true}))
   .filter(entry=>entry.isDirectory()&&skillNameOK(entry.name)).map(entry=>entry.name);}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
 }
 const [installed,{rows}]=await Promise.all([
  installedSkills(),
  db.query<{agent_id:string;skill_name:string}>('SELECT agent_id::text,skill_name FROM agent_skill_visibility WHERE enabled'),
 ]);
 const scopes=new Set(rows.map(row=>JSON.stringify([row.agent_id,row.skill_name])));
 return {agents,resources:[...new Set([...installed,...rows.map(row=>row.skill_name)])].sort().map(name=>{
  const unavailable=skillsRoot&&loadBoundSkills(skillsRoot,[name]).skills.length?undefined:'Skill 文件不可用，请先修复文件';
  return {id:name,name,grants:Object.fromEntries(agents.map(agent=>[agent.id,{
   scope:scopes.has(JSON.stringify([agent.id,name]))?'all':'none',unavailable,
  }]))};
 })};
}

function validBindingChange(change:unknown,kind:Resource['kind']):change is ResourceBindingChange {
 if(!change||typeof change!=='object')return false;
 const {agent_id,previous,enabled}=change as Partial<ResourceBindingChange>;
 return typeof agent_id==='string'&&/^\d+$/.test(agent_id)&&
  (previous==='none'||previous==='all'||previous==='partial')&&
  typeof enabled==='boolean'&&(enabled===(previous==='none')||(kind==='mcp'&&previous==='partial'&&enabled));
}

function bindingUpdate(resource:Resource,value:unknown){
 const {changes,registration_id}=(value??{}) as {changes?:unknown;registration_id?:unknown};
 if(!Array.isArray(changes)||changes.length<1||changes.length>1000||
  !changes.every((change):change is ResourceBindingChange=>validBindingChange(change,resource.kind)))
  throw fail(400,'授权变更无效');
 const byID=new Map(changes.map(change=>[change.agent_id,change]));
 if(byID.size!==changes.length)throw fail(400,'授权变更包含重复 Agent');
 return {resource,registration_id,byID};
}

async function updateResourceBatch(db:Database,updates:ReturnType<typeof bindingUpdate>[],skillsRoot?:string){
 const ids=[...new Set(updates.flatMap(update=>[...update.byID.keys()]))];
 const nameOf=({resource}:typeof updates[number])=>`${resource.kind}:${resource.id}`;
 if(!updates.length||new Set(updates.map(nameOf)).size!==updates.length||
  updates.reduce((count,update)=>count+update.byID.size,0)>1000)throw fail(400,'授权批次无效');
 // Tool rows must be locked in database key order, matching the Agent-side batch.
 const ordered=updates.slice().sort((a,b)=>nameOf(a)<nameOf(b)?-1:nameOf(a)>nameOf(b)?1:0);
 await db.transaction(async tx=>{
  const {rows}=await tx.query<BindingAgent>(
   "SELECT id::text,key,name,enabled FROM agents WHERE id::text=ANY($1::text[]) AND key<>'retester' ORDER BY agents.id FOR UPDATE",
   [ids],
  );
  if(rows.length!==ids.length)throw fail(409,'Agent 列表已变化，请刷新后重试');
  const tools=ordered.filter(update=>update.resource.kind==='tool').map(update=>update.resource.id);
  if(tools.length)await tx.query('SELECT key FROM tools WHERE key=ANY($1::text[]) ORDER BY key FOR UPDATE',[tools]);
  for(const {resource,byID,registration_id} of ordered){
   const {kind,id}=resource;
   const binding=await resourceBindings(tx,resource,skillsRoot,true);
   if(kind==='tool'&&binding.registration_id!==registration_id)throw fail(409,`工具 ${id} 已重新创建，请刷新后重试`);
   for(const agent of rows){
    const change=byID.get(agent.id);
    if(!change)continue;
    if(binding.scope(agent.key)!==change.previous)throw fail(409,`${agent.name} 对 ${id} 的授权已变化，请刷新后重试`);
    const unavailable=binding.unavailable(agent.key);
    if(change.enabled&&unavailable)throw fail(409,unavailable);
    const operation=kind==='mcp'?{kind,server_id:Number(id),mode:change.enabled?'all':'none'}:
     kind==='tool'?{kind,key:id,registration_id,enabled:change.enabled}:{kind,name:id,enabled:change.enabled};
    await applyAccessChange(tx,agent.key,agent.id,operation,skillsRoot);
   }
  }
 });
}

export function registerAgentToolAccessRoutes(app:FastifyInstance){
 app.get('/api/agents/:key/tool-access',req=>readAgentToolAccess(app.db,(req.params as {key:string}).key,app.skillsRoot));
 app.patch('/api/agents/:key/tool-access',async req=>{
  const key=(req.params as {key:string}).key;
  await updateAgentToolAccess(app.db,key,req.body,app.skillsRoot);
  return {ok:true};
 });
 app.get<{Params:Resource}>('/api/resource-access/:kind/:id',req=>
  readResourceAccess(app.db,parseResource(req.params),app.skillsRoot));
 app.patch<{Params:Resource}>('/api/resource-access/:kind/:id',async req=>{
  await updateResourceBatch(app.db,[bindingUpdate(parseResource(req.params),req.body)],app.skillsRoot);
  return {ok:true};
 });
 app.get<{Params:{kind:string}}>('/api/resource-access/matrix/:kind',req=>{
  const {kind}=req.params;
  if(kind!=='tool'&&kind!=='mcp'&&kind!=='skill')throw fail(400,'无效资源类型');
  return readBindingMatrix(app.db,kind,app.skillsRoot);
 });
 app.patch('/api/resource-access/matrix',async req=>{
  const {updates}=(req.body??{}) as {updates?:unknown};
  if(!Array.isArray(updates)||updates.length<1||updates.length>1000)throw fail(400,'授权批次无效');
  const batch=updates.map(update=>{
   if(!update||typeof update.kind!=='string'||typeof update.id!=='string')throw fail(400,'无效资源标识');
   return bindingUpdate(parseResource(update),update);
  });
  await updateResourceBatch(app.db,batch,app.skillsRoot);
  return {ok:true};
 });
}
