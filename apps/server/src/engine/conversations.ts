import {listConversations} from '../db/independent-conversations.js';
import {IndependentChats,independent} from './independent-chat.js';
import { availableDomainTools } from '../tools/index.js';
import { CONTEXT_LAYOUT_VERSION } from '../agent/prompt-context.js';
import {nativeToolNames} from '../agent/native-tools.js';
import {acquireRuntimeResources,type RuntimeResourceLease} from './runtime-resources.js';
import type {ActivityJournal} from './activity-outbox.js';
import {assertActiveRole} from '../agent/retired-roles.js';
import {randomUUID} from 'node:crypto';
import {prepareAgentRunSession,type NativeRunSession} from '../agent/native-run-session.js';
import {LiveStreamWriter,runnerActivityMetadata} from './live-stream.js';
import {createTrackedRunner} from './runtime-config.js';
import {EventEmitter} from 'node:events';
import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import type {Database} from '../db/index.js';
import type {Engine,ModelResolver} from './engine.js';
import {acquireSessionLease} from './session-lease.js';
import {AgentRunner,type RunnerActivity} from '../pi/runner.js';
import { agentRunConfig,agentBudgets,applyToolBindings,disabledBuiltinTools,executionTools,roleExecutionGuard } from '../agent/roles.js';
import {systemRolePrompt,constraintBlock,GENERIC_WRAPUP,hostProtocol} from '../agent/prompts.js';
import {roleResources} from '../agent/resources.js';
import {skillDir} from '../config/index.js';
import {runContext,type AgentRole} from '../tools/context.js';
import {loadConstraints} from '../tools/index.js';
import {prepareAttachments} from '../evidence/attachments.js';

const ORCHESTRATORS=new Set(['goals','planner','mainagent','worker','retester']);
export class ConversationService {
 readonly bus=new EventEmitter();
 private active=new Map<number,{controller:AbortController;done:Promise<void>;input?:{runner:AgentRunner;runID:number}}>();
 private closing=false;
 readonly pi:IndependentChats;
 constructor(private db:Database,private resolve:ModelResolver,private dataDir:string,private engine:Engine,private egress?:string){this.pi=new IndependentChats(db,dataDir,resolve);}
 async list(){
  return listConversations(this.db);
 }
 async create(key:string,title='',profile?:number|null,taskID?:number,writeDB:Database=this.db):Promise<Record<string,unknown>>{
  if(!writeDB.transactionClient)return writeDB.transaction(tx=>this.create(key,title,profile,taskID,tx));
  await writeDB.query('SELECT pg_advisory_xact_lock(4200000004)');
  assertActiveRole(key);
  const agent=await writeDB.platform().getAgentByKey(key);
  if(!agent||!agent.enabled||ORCHESTRATORS.has(key))throw Object.assign(new Error('该角色不能创建独立对话'),{statusCode:400});
  const cleanTitle=title.trim()||'新对话';
  if(Array.from(cleanTitle).length>120)throw Object.assign(new Error('标题最多 120 个字符'),{statusCode:400});
  if(profile!==undefined&&profile!==null){const row=await writeDB.query('SELECT id FROM llm_profiles WHERE id=$1',[profile]);if(!row.rowCount)throw Object.assign(new Error('指定的 LLM 配置不存在'),{statusCode:400});}
  if(taskID&&!await writeDB.tasks().getTask(taskID))throw Object.assign(new Error('task not found'),{statusCode:404});
  return (await writeDB.query('INSERT INTO conversations(agent_key,title,llm_profile_id,task_id) VALUES($1,$2,$3,$4) RETURNING *',[key,cleanTitle,profile??null,taskID??null])).rows[0]!;
 }
 async update(id:number,patch:{title?:string;pinned?:boolean}){
  await this.assertWritable(id);
  const title=patch.title?.trim();
  if(patch.title!==undefined&&(!title||Array.from(title).length>120))throw Object.assign(new Error('标题不能为空且最多 120 个字符'),{statusCode:400});
  const row=(await this.db.query(`UPDATE conversations SET title=COALESCE($2,title),pinned_at=CASE WHEN $3::boolean IS NULL THEN pinned_at WHEN $3 THEN COALESCE(pinned_at,now()) ELSE NULL END
   WHERE id=$1 RETURNING *`,[id,title??null,patch.pinned??null])).rows[0];
  if(!row)throw Object.assign(new Error('conversation not found'),{statusCode:404});return row;
 }
 async assertWritable(id:number){
  const row=(await this.db.query('SELECT c.agent_key,a.id AS agent_id FROM conversations c LEFT JOIN agents a ON a.key=c.agent_key WHERE c.id=$1',[id])).rows[0];
  if(!row)throw Object.assign(new Error('会话不存在'),{statusCode:404});
  assertActiveRole(String(row.agent_key));
  if(!row.agent_id)throw Object.assign(new Error('该 Agent 已删除，历史会话仅供读取'),{statusCode:410});
 }
 async setProfile(id:number,profile:number|null){
  await this.assertWritable(id);
  if(profile!==null&&!(await this.db.query('SELECT id FROM llm_profiles WHERE id=$1',[profile])).rowCount)throw Object.assign(new Error('指定的 LLM 配置不存在'),{statusCode:400});
  const r=await this.db.query('UPDATE conversations SET llm_profile_id=$2 WHERE id=$1 RETURNING id',[id,profile]);
  if(!r.rowCount)throw Object.assign(new Error('conversation not found'),{statusCode:404});return {ok:true};
 }
 async remove(id:number){
  await this.assertWritable(id);
  if((await this.stop(id)).status==='stopping')return {status:'stopping'};
  await this.pi.drop(id);
  const r=await this.db.query('DELETE FROM conversations WHERE id=$1 RETURNING id',[id]);
  if(!r.rowCount)throw Object.assign(new Error('conversation not found'),{statusCode:404});return {deleted:Number(r.rows[0]!.id)};
 }
 async enqueue(id:number,message:string,attachments:unknown=[],requestID:string=randomUUID(),writeDB:Database=this.db){
  if((!message.trim()&&(!Array.isArray(attachments)||attachments.length===0))||message.length>100000)throw Object.assign(new Error('消息为空或过长'),{statusCode:400});
  const row=await writeDB.transaction(async tx=>{
   await tx.query('SELECT pg_advisory_xact_lock(4200000004)');
   if((await tx.query('SELECT key FROM runtime_session_leases WHERE key=$1 AND expires_at>now()',[`compact:conversation:${id}`])).rowCount)
    throw Object.assign(new Error('会话正在压缩，请完成或停止压缩后再发送'),{statusCode:409});
   const conv=(await tx.query('SELECT * FROM conversations WHERE id=$1 FOR UPDATE',[id])).rows[0];
   if(!conv)throw Object.assign(new Error('conversation not found'),{statusCode:404});
   assertActiveRole(String(conv.agent_key));
   const existing=await tx.query('SELECT id FROM conversation_runs WHERE conversation_id=$1 AND turn_id=$2',[id,requestID]);
   if(existing.rows[0])return existing.rows[0];
   const agent=await tx.platform().getAgentByKey(String(conv.agent_key));
   if(!agent)throw Object.assign(new Error('该 Agent 已删除，历史会话仅供读取'),{statusCode:410});
   if(!agent.enabled)throw Object.assign(new Error('该 Agent 已停用，请先启用后再发送消息'),{statusCode:409});
   if(ORCHESTRATORS.has(String(conv.agent_key)))throw Object.assign(new Error('请通过该角色的专用入口执行'),{statusCode:409});
   if((await tx.query("SELECT id FROM conversation_runs WHERE conversation_id=$1 AND status IN ('queued','running')",[id])).rowCount)throw Object.assign(new Error('当前会话仍有待处理消息'),{statusCode:409});
   const first=(await tx.query('SELECT id FROM conversation_activities WHERE conversation_id=$1 AND worker=\'user\' LIMIT 1',[id])).rowCount===0;
   await tx.query("INSERT INTO conversation_activities(conversation_id,worker,kind,summary,detail,metadata) VALUES($1,'user','user',$2,$3,$4::jsonb)",[id,message.slice(0,1000),message,JSON.stringify({turn_id:requestID,attachments})]);
   await tx.query("UPDATE conversations SET title=CASE WHEN title='' OR title='新对话' THEN $2 ELSE title END WHERE id=$1",[id,(message.trim().split(/\r?\n/,1)[0]||'附件消息').slice(0,40)]);
   if(!first)await tx.query('UPDATE conversations SET updated_at=now() WHERE id=$1',[id]);
   return (await tx.query('INSERT INTO conversation_runs(conversation_id,message,attachments,turn_id) VALUES($1,$2,$3::jsonb,$4) RETURNING id',[id,message,JSON.stringify(attachments),requestID])).rows[0]!;
  });
  if(!writeDB.transactionClient)void this.pump().catch(()=>{});return {status:'queued',run_id:Number(row.id)};
 }
 // Only a manually started, unbound conversation publishes its PI input.
 async conversationInput(id:number,expectedRun?:number){
  const current=this.active.get(id)?.input;
  const row=(await this.db.query(`SELECT c.agent_key,r.id AS run_id FROM conversations c
    JOIN agents a ON a.key=c.agent_key AND a.enabled
    LEFT JOIN conversation_runs r ON r.conversation_id=c.id AND r.status='running' AND r.trigger_id IS NULL
    WHERE c.id=$1 AND c.task_id IS NULL`,[id])).rows[0];
  if(!row||ORCHESTRATORS.has(String(row.agent_key)))throw Object.assign(new Error('仅支持可写的独立对话'),{statusCode:404});
  if(expectedRun!==undefined&&expectedRun!==Number(row.run_id))
   throw Object.assign(new Error('当前回复已切换，请核对后再发送'),{statusCode:409});
  if(!current||current.runID!==Number(row.run_id)||this.active.get(id)?.input!==current)return;
  return current.runner;
 }
 async stop(id:number){
  await this.db.query("UPDATE conversation_runs SET status='stopped',finished_at=now() WHERE conversation_id=$1 AND status='queued'",[id]);
  await this.db.query('UPDATE runtime_session_leases SET stop_requested=true WHERE key=$1',[`conversation:${id}`]);
  this.active.get(id)?.controller.abort('user');await this.active.get(id)?.done;
  const pending=!!(await this.db.query('SELECT key FROM runtime_session_leases WHERE key=$1 AND expires_at>now()',[`conversation:${id}`])).rowCount;
  return {status:pending?'stopping':'stopped'};
 }
 async shutdown(){this.closing=true;for(const a of this.active.values())a.controller.abort('shutdown');await Promise.allSettled([...this.active.values()].map(a=>a.done));await this.pi.shutdown();}
 async pump(){
  if(this.closing)return;
  // Interrupted runs are visible; the next user turn resumes native history without replaying tool effects.
  await this.db.query(`UPDATE conversation_runs r SET status='failed',error='执行器已离线；会话历史已保留，可发送新消息继续',finished_at=now()
   WHERE status='running' AND NOT EXISTS(SELECT 1 FROM runtime_session_leases l WHERE l.key='conversation:'||r.conversation_id AND l.token=r.token AND l.expires_at>now())`);
  const rows=await this.db.query("SELECT DISTINCT r.conversation_id FROM conversation_runs r JOIN conversations c ON c.id=r.conversation_id WHERE r.status='queued' AND c.agent_key<>'retester' ORDER BY r.conversation_id LIMIT 32");
  for(const r of rows.rows){const id=Number(r.conversation_id);if(this.active.has(id))continue;
   const controller=new AbortController();const done=this.run(id,controller).catch(()=>{}).finally(()=>this.active.delete(id));this.active.set(id,{controller,done});}
 }
 private async run(id:number,controller:AbortController){
  const lease=await acquireSessionLease(this.db,`conversation:${id}`,controller);
  let runner:AgentRunner|undefined,activeSession:NativeRunSession|undefined,runID=0,tail=Promise.resolve();
  let native:Awaited<ReturnType<IndependentChats['open']>>|undefined,cacheable=false;
  let writer:LiveStreamWriter|undefined;let turnID="";
  let journal:ActivityJournal|undefined;
  let resourceLease:RuntimeResourceLease|undefined;
  const persist=(a:RunnerActivity)=>{
   this.bus.emit(`conversation:${id}`,a);
   writer?.push(a);
   if(['assistant_delta','queue_update'].includes(a.kind))return;
   const kind=a.kind==='host_status'||a.kind==='run_metadata'||a.kind==='settled'?'status':a.kind==='tool_start'?'tool_use':a.kind==='tool_end'?'tool_result':a.kind==='usage'?'usage':a.kind==='assistant_message_end'&&a.isThinking?'thinking':'assistant';
   const detail=a.kind==='tool_start'?JSON.stringify(a.args):'text' in a?a.text??'':'';
   const stream=a.kind==='assistant_message_end'?a.streamID:undefined,channel=a.kind==='assistant_message_end'&&a.isThinking?'thinking':'text';
   if(!journal)throw new Error('Conversation activity run has not been claimed');
   const pending=journal.append({worker:'assistant',kind,tool:'toolName' in a?a.toolName:undefined,tool_use_id:'toolCallId' in a?a.toolCallId:undefined,
    summary:detail.slice(0,1000),detail,is_error:'isError' in a?a.isError:false,input_tokens:a.kind==='usage'?a.input:0,
    output_tokens:a.kind==='usage'?a.output:0,cache_read_tokens:a.kind==='usage'?a.cacheRead:0,cache_write_tokens:a.kind==='usage'?a.cacheWrite:0,
    metadata:{turn_id:turnID,...runnerActivityMetadata(a)}},stream?()=>writer?.deferFinal(stream,channel):undefined)
    .then(async()=>{if(stream)await writer?.committed(stream,channel);});
   tail=pending.catch(()=>{});
   return pending;
  };
  try{
   const claimed: (Record<string, unknown> & {run:Record<string, unknown>}) | undefined = await this.db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(4200000003)');
    const c=(await tx.query('SELECT c.*,a.enabled,a.trigger_run_mode,a.trigger_max_parallel FROM conversations c JOIN agents a ON a.key=c.agent_key WHERE c.id=$1',[id])).rows[0];
    if(!c||!c.enabled)return;assertActiveRole(String(c.agent_key));
    const count=await tx.query("SELECT count(*) n FROM conversation_runs r JOIN conversations c ON c.id=r.conversation_id WHERE c.agent_key=$1 AND r.trigger_id IS NOT NULL AND r.status='running'",[c.agent_key]);
    const configured=Number(c.trigger_max_parallel);
    const limit=c.trigger_run_mode==='parallel'?(Number.isFinite(configured)?Math.max(0,configured):5):1;
    if(limit>0&&Number(count.rows[0]!.n)>=limit)return;
    const r=await tx.query(`UPDATE conversation_runs SET status='running',token=$2,started_at=now() WHERE id=(SELECT id FROM conversation_runs WHERE conversation_id=$1 AND status='queued' AND (trigger_id IS NULL OR EXISTS(SELECT 1 FROM agent_triggers t WHERE t.id=conversation_runs.trigger_id AND t.enabled)) ORDER BY id LIMIT 1 FOR UPDATE) RETURNING *`,[id,lease.token]);
    return r.rows[0]?{...c,run:r.rows[0]}:undefined;
   });
   if(!claimed)return;runID=Number(claimed.run.id);
   turnID=String(claimed.run.turn_id||`conversation:${runID}`);
   journal=this.engine.activityOutbox.writer({scope:'conversation',scopeID:id,runID,token:lease.token,turnID});
   writer=new LiveStreamWriter(this.db,'conversation',id,{worker:'assistant',turn_id:turnID});
   const role=String(claimed.agent_key),taskID=Number(claimed.task_id)||0,task=taskID?await this.db.tasks().getTask(taskID):null;
   resourceLease=await acquireRuntimeResources(this.db,{taskID,role,conversationID:id},controller.signal,
    ()=>persist({kind:'host_status',phase:'resource_wait',text:'正在等待执行资源；尚未加载模型会话或连接 MCP'}));
   controller.signal.throwIfAborted();
   const config=await agentRunConfig(this.db,role);
   const attachment=await prepareAttachments(this.db,this.dataDir,id,claimed.run.attachments,'conversation');
   let message=String(claimed.run.message);
   const pendingReports=new Set<number>();
   const onQueuedInput=claimed.task_id==null && claimed.run.trigger_id==null && !ORCHESTRATORS.has(role)
    ? async (text:string)=>{await journal!.append({worker:'user',kind:'user',summary:text.slice(0,1000),detail:text,
       metadata:{turn_id:turnID,queued_input:true}});}
    : undefined;
   if(independent(claimed)&&!claimed.run.trigger_id){
    native=await this.pi.open(claimed,controller.signal);
    if(attachment.images.length&&!native.options.model.input.includes('image'))throw new Error('模型未启用图片输入');
    runner=await createTrackedRunner(this.db,0,'pi',{
      ...native.options,resourceLease,turnID,
      ...agentBudgets(config,{maxTurns:30,maxDurationMs:1200_000}),
      nativeActivity:{source:{scope:'conversation',scopeID:id,runID,token:lease.token,turnID},worker:'assistant',turn_id:turnID},
      guard:async()=>{await lease.assert();return undefined;},onActivity:persist,
      onQueuedInput,
    },id);
   }else{
   const model=await this.resolve(taskID,role,{conversationID:id,profileID:Number(claimed.llm_profile_id)||undefined});
   const cwd=path.join(this.dataDir,'conversations',String(id));await mkdir(cwd,{recursive:true});
   activeSession=await prepareAgentRunSession(this.db,{taskID,expID:task?.exploration_id??0,role,conversationID:id},path.join(cwd,'session.jsonl'),controller.signal);
   const ctx=runContext(this.db,taskID,task?.exploration_id??0,role as AgentRole,{cwd,conversationID:id,hooks:{assertOwnership:lease.assert,platform:this.engine,dispatchIntent:(_exp,intent)=>this.engine.dispatchIntent(taskID,intent),killWork:(_exp,intent,reason,source)=>this.engine.killWork(taskID,intent,reason,source),steerWork:async(_exp,intent,correction,source)=>{await this.engine.steerWork(taskID,intent,correction,source);},notifyIntent:()=>this.engine.notify(taskID),notifyGoalMet:()=>this.engine.notify(taskID),goalsChanged:async()=>{this.engine.notify(taskID);},constraintsChanged:()=>this.engine.notify(taskID)},userMessage:String(claimed.run.message??'')});
   ctx.agentSessionState=activeSession.snapshot;
   if(role==='reporter'){
    const jobs=await this.db.query('SELECT finding_id FROM finding_report_jobs WHERE conversation_id=$1 AND run_id=$2',[id,runID]);
    for(const job of jobs.rows)pendingReports.add(Number(job.finding_id));
   }
   // Trigger metadata is authoritative; model prose cannot silently skip a queued report.
   if(role==='reporter'&&Array.isArray(claimed.run.event_keys)){
    const expected=await this.db.query(`SELECT f.id FROM agent_trigger_events e JOIN findings f ON f.id=(e.payload->>'finding_id')::bigint
      WHERE e.event_key=ANY($1::text[]) AND e.kind='finding' AND ($2::bigint=0 OR f.task_id=$2) AND finding_readable(f.id)
      AND (COALESCE(f.report,'')='' OR f.report_evidence_version IS DISTINCT FROM f.evidence_version)`,[claimed.run.event_keys,taskID]);
    for(const row of expected.rows){pendingReports.add(Number(row.id));await this.db.query('INSERT INTO finding_report_jobs(finding_id,conversation_id,run_id,evidence_version,report_revision) SELECT id,$2,$3,evidence_version,report_revision FROM findings WHERE id=$1 ON CONFLICT DO NOTHING',[row.id,id,claimed.run.id]);}
   }
   let reportSaved=false;
   const tools=availableDomainTools(ctx,{profileID:Number(claimed.llm_profile_id)||0,reportRunID:runID,pendingReports,onSaved:()=>{reportSaved=true;}});
   const execution=await executionTools(ctx,cwd,{egressAddr:this.egress,egressScope:`conversation:${id}:${lease.token}`,signal:controller.signal});
   tools.push(...execution.tools);
   const bound=await applyToolBindings(this.db,role,tools),disabled=await disabledBuiltinTools(this.db,role),resources=await roleResources(this.db,role,skillDir());
   if(role==='reporter'&&(!bound.some(t=>t.name==='get_finding')||!bound.some(t=>t.name==='update_finding_report')))throw new Error('Reporter 的必要读取或保存工具已禁用');
   if(attachment.images.length&&!model.model.input.includes('image'))throw new Error('模型未启用图片输入');
   const prompt=await systemRolePrompt(this.db,role);
   runner=await createTrackedRunner(this.db,taskID,role,{resourceLease,turnID,onQueuedInput,...model,...resources,cwd,agentDir:path.join(this.dataDir,'pi-agent'),resumeSessionPath:activeSession.file,signal:controller.signal,
    nativeActivity:{source:{scope:'conversation',scopeID:id,runID,token:lease.token,turnID},worker:'assistant',turn_id:turnID},flushNativeSession:activeSession.flush,
    canonicalSessionPath:activeSession.canonical,onSessionCompacted:async manager=>{await activeSession!.compact(manager);},archiveDiagnostics:activeSession.diagnostics,
    stopWhen:role==='reporter'?async()=>reportSaved&&pendingReports.size===0:undefined,
    ...agentBudgets(config,{maxTurns:30,maxDurationMs:1200_000}),maxWrapupTurns:config.wrapupMaxTurns||2,
    wrapup:role==='pi'&&!config.wrapupPrompt?undefined:({reason})=>role==='reporter'
      ?pendingReports.size?{prompt:config.wrapupPrompt||hostProtocol('reporter')}:undefined
      :reason!=='settled'?{prompt:config.wrapupPrompt||GENERIC_WRAPUP}:undefined,
    extensionFactories:execution?.extensions,
    nativeMinimal:role==='pi',contextLayout:role==='pi'?undefined:CONTEXT_LAYOUT_VERSION,systemPrompt:prompt,customTools:bound,persistBoundaryContext:!!task,
    boundaryContext:task?async()=>{
      const current=(await this.db.query<{description:string;goal:string}>(
        'SELECT description,goal FROM tasks WHERE id=$1 AND exploration_id=$2 AND deleted_at IS NULL',
        [taskID,task.exploration_id],
      )).rows[0];
      if(!current)throw new Error('当前绑定任务已删除或变更');
      return '【当前绑定任务】\n'+JSON.stringify({task_id:taskID,description:current.description,task_goal:current.goal})+
        constraintBlock(await loadConstraints(this.db,task.exploration_id));
    }:undefined,
    toolAllowlist:[...(execution?.names??[]),...bound.map(t=>t.name),...nativeToolNames(role,!!task).filter(n=>!disabled.has(n)),...(resources.mcpEntries?.length?['mcp__*']:[])],
    guard:async g=>{await activeSession!.flush();await lease.assert();await agentRunConfig(this.db,role);const permitted=await applyToolBindings(this.db,role,[{name:g.toolName}]);if(!permitted.length)return {block:true,reason:'工具已禁用或解除绑定'};return task?roleExecutionGuard(ctx)(g):undefined;},onActivity:persist},id);

   const triggerEvents=claimed.run.trigger_id?(await this.db.query('SELECT event_key,kind,task_id,payload FROM agent_trigger_events WHERE event_key=ANY($1::text[]) ORDER BY id',[claimed.run.event_keys??[]])).rows:null;
   message=triggerEvents?JSON.stringify(triggerEvents.map(event=>({source:'blackboard',kind:event.kind,task_id:event.task_id,event_key:event.event_key,
     ...Object.fromEntries(Object.entries(event.payload as Record<string,unknown>??{}).filter(([key,value])=>/(?:_id|_version)$/.test(key)&&(typeof value==='string'||typeof value==='number')))}))):String(claimed.run.message);
   }
   await this.db.query('UPDATE conversations SET session_file=$2 WHERE id=$1',[id,runner.sessionFile??path.join(this.dataDir,'conversations',String(id),'session.jsonl')]);
   const active=this.active.get(id);
   if(active&&onQueuedInput)active.input={runner,runID};
   const result=await runner.prompt(message+(attachment.text?'\n\n'+attachment.text:''),attachment.images);
   await tail;if(!result.aborted&&pendingReports.size)throw new Error('报告未按证据版本保存');
   await runner.acknowledgeNativeActivities();
   await this.db.query("UPDATE conversation_runs SET status=$3,finished_at=now() WHERE id=$1 AND token=$2",[runID,lease.token,result.aborted?'stopped':'completed']);
   cacheable=!result.aborted;
  }catch(error){if(runID)await this.db.query('UPDATE conversation_runs SET status=$3,error=$4,finished_at=now() WHERE id=$1 AND token=$2',[runID,lease.token,controller.signal.aborted?'stopped':'failed',String(error).slice(0,2000)]);}
  finally{
   const owner=this.active.get(id);
   if(owner)owner.input=undefined;
   let cleanupError:unknown;
   try{await runner?.dispose();}catch(error){cleanupError=error;}
   try{await native?.close(cacheable&&!cleanupError);}catch(error){cleanupError??=error;}
   try{await activeSession?.close();}catch(error){cleanupError??=error;}
   await tail.catch(()=>{});
   await journal?.close().catch(()=>{});
   try{
    if(cleanupError&&runID)await this.db.query('UPDATE conversation_runs SET status=$3,error=$4,finished_at=now() WHERE id=$1 AND token=$2',[runID,lease.token,controller.signal.aborted?'stopped':'failed',String(cleanupError).slice(0,2000)]);
    if(runID)await this.db.query(`INSERT INTO conversation_activities(conversation_id,worker,kind,summary,metadata)
     SELECT $1,'assistant','result',COALESCE(NULLIF(error,''),'回复结束'),jsonb_build_object('turn_id',$2::text,'event_type','lifecycle','status',status)
     FROM conversation_runs WHERE id=$3 AND token=$4 AND status IN ('completed','stopped','failed')`,[id,turnID,runID,lease.token]);
   }finally{try{await writer?.close().catch(()=>{});}finally{resourceLease?.release();await lease.release();this.bus.emit(`conversation:${id}`,{kind:'settled'});}}
  }
 }
}
