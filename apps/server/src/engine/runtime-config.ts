import {assertMcpAccess} from '../agent/mcp-access.js';
import {compactionDisabled} from '../agent/context-policy.js';
import {checkCommandGate,completeGateCalls,finishGateRuntime,withGateScope} from '../safety/command-gate.js';
import {customToolUsageCatalog} from '../db/custom-tool-usage.js';
import {seriesRuntimeToolPrompt} from '../agent/series-exact-prompts.js';
import {waitForHumanInput,interruptHumanInputs,reconcileHumanInputs} from '../db/human-input.js';
import {acquireRuntimeResources,resourceScope,type RuntimeResourceLease} from './runtime-resources.js';
import {prepareToolDeclarations} from '../agent/tool-declarations.js';
import {assertToolBinding} from '../agent/tool-registry.js';
import {customToolRegistration} from '../tools/custom.js';
import {skillReadAccess} from '../agent/resources.js';
import {platformPolicy,validatePlatformRunner} from '../pi/platform-policy.js';
import {resolveRolePrompt,hostProtocol} from '../agent/prompts.js';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import type {Database} from '../db/index.js';
import {AgentRunner,type AgentRunnerOptions} from '../pi/runner.js';
import {resolveModelProfiles} from '../pi/modelResolver.js';
import {registerNativeActivityRun} from './native-activity-recovery.js';
import { trackWorkspaceFileWrites } from '../pi/workspace-file-changes.js';
import { lockTaskWorkspace } from '../db/task-workspace-lock.js';

const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export async function configuredRole(db:Database,taskID:number,role:string,conversationID?:number,sessionKey?:string,native=false){
 if(native&&conversationID&&role==='pi'&&!taskID){
  const row=(await db.query('SELECT pi_options,llm_profile_id,thinking_level FROM conversations WHERE id=$1',[conversationID])).rows[0]!;
  const settings=row.pi_options as {mode:string}|null??await resolveRolePrompt(db,role);
  const resolved=await resolveModelProfiles(db,0,role,{conversationID,profileID:Number(row.llm_profile_id)||undefined});
  return {platform_policy:await platformPolicy(db,role),model:resolved.resolution,model_hash:digest(resolved.profiles),
   prompt_source:'mode' in settings?settings.mode:settings.source,prompt_version:digest(settings),thinking_level:row.thinking_level};
 }
 const agent=await db.platform().getAgentByKey(role);
 const prompt=await resolveRolePrompt(db,role);
 const tools=(await db.query('SELECT key,enabled,description,exec FROM tools WHERE agents ? $1 ORDER BY key',[role])).rows;
 const resources=(await db.query(`SELECT v.resource_kind,v.resource_id,v.mcp_tool_name,v.enabled,m.enabled AS server_enabled,m.transport,m.url,m.command,m.args,m.env,m.insecure
  FROM agent_visibility v JOIN agents a ON a.id=v.agent_id LEFT JOIN mcp_servers m ON m.id=v.resource_id
  WHERE a.key=$1 ORDER BY v.resource_id,v.mcp_tool_name`,[role])).rows;
 const skills=(await db.query('SELECT v.skill_name,v.enabled FROM agent_skill_visibility v JOIN agents a ON a.id=v.agent_id WHERE a.key=$1 ORDER BY v.skill_name',[role])).rows;
 const conv=conversationID?(await db.query('SELECT llm_profile_id FROM conversations WHERE id=$1',[conversationID])).rows[0]:undefined;
 const resolved=await resolveModelProfiles(db,taskID,role,{conversationID,profileID:Number(conv?.llm_profile_id)||undefined,sessionKey});
 return {planner_context_budget_tokens:role==='planner'?await db.platform().getSetting('planner_context_budget_tokens'):undefined,
  worker_context_budget_tokens:role==='worker'?await db.platform().getSetting('worker_context_budget_tokens'):undefined,
  platform_policy:await platformPolicy(db,role),enabled:agent?.enabled??true,prompt_source:prompt.source,prompt_version:prompt.version,agent_hash:digest(agent),prompt_hash:digest([prompt.template,hostProtocol(role)]),tools_hash:digest(tools),resources_hash:digest([resources,skills]),
  model_hash:digest(resolved.profiles),model:resolved.resolution};
}

/** Domain observability only: pi continues to own the session/tool loop. */
export async function createTrackedRunner(db:Database,taskID:number,role:string,options:AgentRunnerOptions,conversationID?:number){
 validatePlatformRunner(role,options,taskID);
 const scope={taskID,role,intentID:options.intentID,conversationID,mainSegment:options.mainSegment};
 options.resourceLease?.assert(resourceScope(db,scope));
 const ownsResource=!options.resourceLease;
 const resourceLease=options.resourceLease??await acquireRuntimeResources(db,scope,options.signal,
  ()=>options.onActivity?.({kind:'host_status',phase:'resource_wait',text:'正在等待执行资源；尚未加载模型会话或连接 MCP'}));
 try{return await createAdmittedRunner(db,taskID,role,{...options,resourceLease},conversationID,ownsResource);}
 catch(error){resourceLease.ready();if(ownsResource)resourceLease.release();throw error;}
}
async function createAdmittedRunner(db:Database,taskID:number,role:string,options:AgentRunnerOptions&{resourceLease:RuntimeResourceLease},conversationID:number|undefined,ownsResource:boolean){
 await options.resourceLease.beginInitialization(options.signal);
 options.signal?.throwIfAborted();
 // Every role, including pooled independent sessions, shares the system switch.
 const compactionEnabled=!await compactionDisabled(db);
 options={...options,compactionSettings:{...options.compactionSettings,enabled:compactionEnabled},
  allowCompaction:async()=>!await compactionDisabled(db)};
 const policy=options.contextPolicy;
 if(policy?.mode==='working_set')options={...options,contextPolicy:{...policy,
  compactionSettings:{...policy.compactionSettings,enabled:compactionEnabled}}};
 else if(policy)options={...options,contextPolicy:{...policy,compactionSettings:{enabled:compactionEnabled}}};
 const configured=await configuredRole(db,taskID,role,conversationID,options.intentID?`intent:${options.intentID}`:options.mainSegment!==undefined?`main:${options.mainSegment}`:undefined,!!options.independent),id=randomUUID();
 if(options.nativeActivity&&!options.inMemory)options={...options,nativeActivityRuntime:id};
 if(options.mcpEntries?.length){
  const servers=await db.query('SELECT id,name FROM mcp_servers WHERE name=ANY($1::text[])',[options.mcpEntries.map(e=>e.name)]);
  options={...options,resourceServers:new Map(servers.rows.map(r=>[String(r.name),Number(r.id)]))};
 }
 if(options.systemPrompt&&!options.nativeMinimal)options={...options,systemPrompt:options.systemPrompt+seriesRuntimeToolPrompt(role,options.cwd,options.toolAllowlist??[],!!options.contextLayout)};

 if (!options.nativeMinimal && options.nativeActivity && options.turnID && (conversationID || taskID > 0)) {
  options = { ...options, writeWorkspaceFile: trackWorkspaceFileWrites(db, {
   scope: { kind: conversationID ? 'conversation' : 'task', id: conversationID ?? taskID, turnID: options.turnID },
   taskID, intentID: options.intentID, cwd: options.cwd, dataDir: path.dirname(options.agentDir),
  }) };
 }
 if(!options.independent)options={...options,...await prepareToolDeclarations(db,role,options)};
 const registrations = new Map(options.customTools?.map(tool => [tool.name, customToolRegistration(tool)]));
 const usageCatalog=options.independent?[]:await customToolUsageCatalog(db);
 // A declaration may outlive a rename/delete-and-recreate. Attribute a direct
 // request to the registration that was loaded into this runner.
 for(const [key,registration_id] of registrations){
  if(registration_id&&!usageCatalog.some(tool=>tool.key===key&&tool.registration_id===registration_id))
   usageCatalog.unshift({key,registration_id});
 }
 options={...options,customUsageCatalog:usageCatalog};
 options.modelPolicy?.setRuntimeID?.(id);
 options.modelPolicy?.setScope?.({intentID:options.intentID,mainSegment:options.mainSegment,turnID:options.turnID});
 const controller=new AbortController();
 const signal=options.signal?AbortSignal.any([options.signal,controller.signal]):controller.signal;
 const effective={run_kind:options.runtimeKind??'agent',resource_reservation:{id:options.resourceLease.id,bytes:options.resourceLease.bytes,lane:options.resourceLease.lane},usage_scope:{intentID:options.intentID,mainSegment:options.mainSegment,turnID:options.turnID},goals_phase:options.goalsPhase,tool_declarations:'all_authorized',context_layout:options.independent?'pi-native':options.contextLayout??'legacy',collaboration_policy:options.independent?undefined:'blackboard-v1',platform_policy:configured.platform_policy,max_turns:options.maxTurns??null,max_duration_ms:options.maxDurationMs??null,wrapup_max_turns:options.maxWrapupTurns??null,
  model:configured.model,model_route:{provider:options.model.provider,id:options.model.id},streaming:options.streaming!==false,
  prompt_hash:digest(options.systemPrompt??''),tools:options.toolAllowlist??[],skills:options.allowedSkills??[],mcp:(options.mcpEntries??[]).map(e=>e.name)};
 const guard=options.guard;
  const register = async (tx: Database) => {
   if(taskID>0){
    await lockTaskWorkspace(tx,taskID);
    const archived=await tx.query("SELECT 1 FROM tasks WHERE id=$1 AND archived_at IS NOT NULL",[taskID]);
    if(archived.rowCount)throw new Error('任务已归档');
   }
   await tx.query('INSERT INTO runtime_role_configs(id,task_id,conversation_id,role,configured,effective,expires_at) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,now()+interval \'20 seconds\')',[id,taskID||null,conversationID??null,role,JSON.stringify(configured),JSON.stringify(effective)]);
  };
  if(taskID>0)await db.transaction(register);
  else await register(db);
 let renewing=false;
 const heartbeat=setInterval(()=>{if(renewing)return;renewing=true;void db.control().query("UPDATE runtime_role_configs SET expires_at=now()+interval '20 seconds' WHERE id=$1 AND finished_at IS NULL AND expires_at>clock_timestamp() RETURNING id",[id]).then(r=>{if(!r.rowCount)controller.abort('执行器已过期');}).catch(()=>{}).finally(()=>{renewing=false;});},5000);heartbeat.unref();
 let runner!:AgentRunner;
 // Only approvals awaiting a result need a completion write. The execution
 // wrapper and PI's activity stream may both observe the same receipt.
 const awaitingResults=new Set<string>();
 const onAwaitingResult=(callID:string)=>{awaitingResults.add(callID);};
 const completeReview=async(callID:string,isError:boolean)=>{
  if(awaitingResults.delete(callID))await completeGateCalls(db,{role,runtimeID:id},callID,isError);
 };
 try{
 runner=await AgentRunner.create({...options,signal,
  wrapExecutionTool:tool=>{
   const wrapped=options.wrapExecutionTool?.(tool)??tool;
   return {...wrapped,execute:async(...args)=>withGateScope({taskID,conversationID,intentID:options.intentID,role,runtimeID:id,onAwaitingResult,onPending:async pendingID=>{await options.onActivity?.({kind:'host_status',phase:'action_review',text:`工具 ${tool.name} 的展开参数或最终请求正等待审批 #${pendingID}，请在门禁拦截页面核对。`});}},async()=>{
    let isError=true;
    try{const result=await wrapped.execute(...args);isError=result.isError===true;return result;}
    finally{await completeReview(args[0],isError);}
   })};
  },
  onActivity:async activity=>{
   if(activity.kind==='tool_end')await completeReview(activity.toolCallId,activity.isError);
   await options.onActivity?.(activity);
  },
  humanInput:taskID>0&&!conversationID&&['worker','planner','mainagent'].includes(role)?(prompt,signal)=>{options.resourceLease.ready();return waitForHumanInput(db,{taskID,runtimeID:id,role,turnID:options.turnID??id,intentID:options.intentID,mainSegment:options.mainSegment},prompt,signal);}:undefined,
  liveAllowedSkills:options.skillsDir?async()=>{const rows=(await db.query('SELECT v.skill_name FROM agent_skill_visibility v JOIN agents a ON a.id=v.agent_id WHERE a.key=$1 AND a.enabled AND v.enabled',[role])).rows;return (options.allowedSkills??[]).filter(name=>rows.some(row=>row.skill_name===name));}:undefined,platform:{role,taskID,conversationID,policy:configured.platform_policy},
  onRequestSize:async (size,purpose)=>{
   await options.onRequestSize?.(size,purpose);
   const updated=await db.query(`UPDATE runtime_role_configs SET effective=effective||jsonb_build_object(
    'last_request_size',$2::jsonb,'first_request_size',COALESCE(effective->'first_request_size',$2::jsonb),
    'request_count',COALESCE((effective->>'request_count')::int,0)+1,
    'last_request_purpose',$3::text,'active_tools',$4::jsonb,'tools_observed_at',clock_timestamp(),'prompt_diagnostics',$5::jsonb,'context_policy',$6::jsonb,
    'compaction_request_count',COALESCE((effective->>'compaction_request_count')::int,0)+CASE WHEN $3='compaction' THEN 1 ELSE 0 END) WHERE id=$1 AND finished_at IS NULL AND expires_at>clock_timestamp() RETURNING id`,[id,JSON.stringify(size),purpose??'conversation',JSON.stringify(runner.activeToolNames),JSON.stringify(runner.promptDiagnostics),JSON.stringify(runner.contextPolicy??null)]);
   if(!updated.rowCount){controller.abort('执行器已过期');throw new Error('执行器已过期，禁止发起模型请求');}
  },
  guard:async g=>{
   if(!(await db.query('SELECT id FROM runtime_role_configs WHERE id=$1 AND finished_at IS NULL AND expires_at>clock_timestamp()',[id])).rowCount){controller.abort('执行器已过期');return {block:true,reason:'执行器已过期'};}
   const agent=(await db.query<{enabled:boolean;id:string;interactive_shell:boolean}>('SELECT enabled,id,interactive_shell FROM agents WHERE key=$1',[role])).rows[0];
   if(g.toolName.startsWith('shell_')&&agent?.interactive_shell!==true)return {block:true,reason:'交互终端已禁用'};
   if(agent?.enabled===false)return {block:true,reason:'角色已禁用'};
   try{await assertToolBinding(db,role,g.toolName,registrations.get(g.toolName));}catch(error){return {block:true,reason:String(error)};}
   const tool=(await db.query('SELECT enabled,agents FROM tools WHERE key=$1',[g.toolName])).rows[0];
   if(tool&&(tool.enabled===false||!Array.isArray(tool.agents)||!tool.agents.includes(role)))return {block:true,reason:'工具已禁用或解除角色绑定'};
   const skillAccess=g.toolName==='read'&&typeof g.args.path==='string'
    ? await skillReadAccess(db,agent?.id,options,g.args.path) : undefined;
   if(skillAccess==='disabled')return {block:true,reason:'Skill 已禁用或解除角色绑定'};
   const prior=await guard?.({...g,skillDocument:skillAccess==='document'});
   if(prior?.block)return prior;
   let reviewed=false;
   const gate=await checkCommandGate(db,{taskID,conversationID,intentID:options.intentID,role,runtimeID:id,onAwaitingResult,onReview:()=>{reviewed=true;},
    onPending:async pendingID=>{await options.onActivity?.({kind:'host_status',phase:'action_review',text:`工具 ${g.toolName} 正等待人工审批 #${pendingID}，可在门禁拦截页面核对参数并决定；尚未执行。`});}},{...g,executionTool:registrations.get(g.toolName)!==undefined});
   if(gate)return gate;
   if(!reviewed)return prior;
   g.signal?.throwIfAborted();
   if(!(await db.query('SELECT 1 FROM runtime_role_configs WHERE id=$1 AND finished_at IS NULL AND expires_at>clock_timestamp()',[id])).rowCount)return {block:true,reason:'执行器已结束，审批不再生效'};
   if(!(await db.query('SELECT 1 FROM agents WHERE key=$1 AND enabled',[role])).rowCount)return {block:true,reason:'角色已禁用'};
   try{await assertToolBinding(db,role,g.toolName,registrations.get(g.toolName));}catch{return {block:true,reason:'审批期间工具授权已撤回'};}
   return guard?.({...g,skillDocument:skillAccess==='document'});
  },
  toolAuthorizationGuard:async name=>{
   if(name.startsWith('shell_')&&!(await db.query('SELECT 1 FROM agents WHERE key=$1 AND enabled AND interactive_shell',[role])).rowCount)
    throw new Error('交互终端已禁用');
   await assertToolBinding(db,role,name,registrations.get(name));
   await options.toolAuthorizationGuard?.(name);
  },
  mcpGuard:async(server,method,tool)=>{
   if(method.startsWith('notifications/')||method==='ping')return;
   await assertMcpAccess(db,role,server,method,tool);
   await options.mcpGuard?.(server,method,tool);
  }});
 Object.assign(effective,{run_kind:options.runtimeKind??'agent',tools_observed_at:new Date().toISOString(),context_policy:runner.contextPolicy,active_tools:runner.activeToolNames,prompt_diagnostics:runner.promptDiagnostics,prompt_source:configured.prompt_source,prompt_version:configured.prompt_version});
  await db.query('UPDATE runtime_role_configs SET effective=$2::jsonb WHERE id=$1',[id,JSON.stringify(effective)]);
  if(options.nativeActivityRuntime)await registerNativeActivityRun(db,id,runner,options.nativeActivity!,options.flushNativeSession);
 }
 catch(error){clearInterval(heartbeat);controller.abort();try{await runner?.dispose();}finally{await interruptHumanInputs(db,id);await finishGateRuntime(db,id);await db.query('UPDATE runtime_role_configs SET finished_at=now(),expires_at=now() WHERE id=$1',[id]);}throw error;}
 options.resourceLease.ready();
 const dispose=runner.dispose.bind(runner);
 const prompt=runner.prompt.bind(runner);
 runner.prompt=async(...args:Parameters<typeof runner.prompt>)=>{
  const task=taskID?await db.tasks().getTask(taskID):null;
  await options.onActivity?.({kind:'run_metadata',runtimeID:id,role,mode:conversationID?'conversation':task?.execution_mode??'unknown',startedAt:new Date().toISOString()});
  return prompt(...args);
 };
 let disposing:Promise<void>|undefined;
 runner.dispose=()=>disposing??=(async()=>{clearInterval(heartbeat);try{await dispose();
  await interruptHumanInputs(db,id);await finishGateRuntime(db,id);
  if(options.nativeActivityRuntime&&runner.nativeActivitiesAcknowledged){
   await options.flushNativeSession?.();
   await db.query('UPDATE native_activity_runs SET completed=true,last_error=NULL,updated_at=now() WHERE runtime_id=$1',[id]);
  }
 }finally{await db.query("UPDATE runtime_role_configs SET finished_at=COALESCE(finished_at,now()),expires_at=LEAST(expires_at,now()),effective=effective||jsonb_build_object('compaction',$2::jsonb,'activity_delivery',$3::jsonb,'native_archive',$4::jsonb,'native_run_history',$5::jsonb) WHERE id=$1",[id,JSON.stringify(runner.compactionDiagnostics),JSON.stringify(runner.activityDiagnostics),JSON.stringify(options.archiveDiagnostics?.()??null),JSON.stringify(runner.runHistoryDiagnostics??null)]);}})().finally(()=>{if(ownsResource)options.resourceLease.release();});
 return runner;
}

/** Reconcile a dead process without declaring success or inventing token usage.
 * Heartbeats and this update serialize on the runtime row; an expired runtime
 * cannot revive itself. Legacy unlinked attempts remain unknown, never guessed. */
export async function recoverExpiredRuntimes(db:Database) {
 return db.transaction(async tx=>{
  const expired=await tx.query(`UPDATE runtime_role_configs SET finished_at=now(),
   effective=effective||'{"stop_reason":"executor_expired","recovered":true}'::jsonb
   WHERE finished_at IS NULL AND expires_at<=clock_timestamp() RETURNING id`);
  const attempts=await tx.query(`UPDATE llm_request_attempts a SET status='aborted',finished_at=now(),
   error='执行器失联或进程退出；请求已中断，用量以计量记录为准',usage=usage||jsonb_build_object('unavailable',COALESCE(usage->>'_quality','unknown') NOT IN ('complete','not_sent'))
   WHERE a.status='running' AND EXISTS(SELECT 1 FROM runtime_role_configs r WHERE r.id=a.runtime_id AND r.finished_at IS NOT NULL)
   RETURNING a.id`);
  await reconcileHumanInputs(tx);
  return {runtimes:expired.rowCount??0,requests:attempts.rowCount??0};
 });
}

export async function runtimeConfiguration(db:Database,scope:{taskID?:number;conversationID?:number}){
 const rows=(await db.query(`SELECT * FROM runtime_role_configs WHERE ${scope.conversationID?'conversation_id':'task_id'}=$1 AND finished_at IS NULL AND expires_at>now() ORDER BY started_at`,[scope.conversationID??scope.taskID])).rows;
 const active=[];
 for(const row of rows){
  const usage=(row.effective as {usage_scope?:{intentID?:number;mainSegment?:number}})?.usage_scope;
  const sessionKey=usage?.intentID?`intent:${usage.intentID}`:usage?.mainSegment!==undefined?`main:${usage.mainSegment}`:undefined;
  const current=await configuredRole(db,Number(row.task_id)||0,String(row.role),Number(row.conversation_id)||undefined,sessionKey,(row.effective as {context_layout?:string}).context_layout==='pi-native'),before=row.configured as Record<string,unknown>;
  const changed=Object.keys(current).filter(key=>!['model','model_hash'].includes(key)&&JSON.stringify(current[key as keyof typeof current])!==JSON.stringify(before[key]));
  active.push({id:row.id,role:row.role,started_at:row.started_at,effective:row.effective,pending:changed.length?{changed_fields:changed,configuration:current,applies:'next_session'}:null});
 }
 const task=scope.taskID?await db.tasks().getTask(scope.taskID):null;
 return {active,configured:{workers:await db.platform().workers(),plan_heartbeat_seconds:task?.plan_heartbeat_seconds??null},application:{disabled_and_authorization:'next_tool_boundary',workers:'next_claim',heartbeat:'next_planner_round',model:'next_request',prompt_tools:'next_session'}};
}
