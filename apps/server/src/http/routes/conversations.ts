import {independentConversationSQL,listConversations} from '../../db/independent-conversations.js';
import {chatOptions,workspaceRoots} from '../../engine/independent-chat.js';
import {registerMessageSearchRoutes} from './message-search.js';
import {serveActivityStream,conversationReadable} from '../activity-stream.js';
import {activityDTO} from '../../engine/live-stream.js';
import {readActivityPage,readActivityContent,readSnapshotContent} from '../../db/activity-content.js';
import type { FastifyInstance } from 'fastify';
import {registerSessionControls} from './session-controls.js';
import {registerTaskToolCallRoutes} from './task-tool-calls.js';
import {registerConversationToolCallRoutes} from './conversation-tool-calls.js';

const activity = activityDTO;
function conversationDTO(row: Record<string, unknown>) {
  return { ...row, parent_conversation_id:row.parent_conversation_id==null?null:Number(row.parent_conversation_id), id: Number(row.id), task_id: row.task_id == null ? null : Number(row.task_id),
    llm_profile_id: row.llm_profile_id == null ? null : Number(row.llm_profile_id),
    read_only: row.read_only === true || row.agent_key === 'retester', retired: row.agent_key === 'retester', pinned: row.pinned_at != null, running: row.running === true };
}

export function registerConversationRoutes(app: FastifyInstance) {
  registerSessionControls(app);
  registerMessageSearchRoutes(app);
  registerConversationToolCallRoutes(app);
  registerTaskToolCallRoutes(app);
  const service = () => app.engine.conversations;
  const db = () => app.db;

  app.get('/api/conversations', async req => {
    const {task:value,scope}=req.query as {task?:string;scope?:string};
    if(scope!==undefined){
      if(scope!=='independent'||value!==undefined)throw Object.assign(new Error('无效会话范围'),{statusCode:400});
      const [rows,agents]=await Promise.all([listConversations(db(),'independent'),db().platform().listAgents()]);
      return {conversations:rows.map(conversationDTO),agents:agents
        .filter(a=>a.enabled&&(['pi','auto','pentest','reporter'].includes(a.key)||(!a.builtin&&a.role==='assistant')))
        .map(a=>({key:a.key,name:a.name,llm_profile_id:a.llmProfileID}))};
    }
    if (value === undefined) return {conversations: (await service().list()).map(conversationDTO)};
    const taskID = Number(value);
    if (!Number.isSafeInteger(taskID) || taskID < 1 || !await db().tasks().getTask(taskID)) {
      throw Object.assign(new Error('任务不存在'), {statusCode: 404});
    }
    // Retester sessions retain their original finding relation rather than a copied task binding.
    const rows = await db().query(`SELECT c.*,COALESCE(c.task_id,f.task_id) AS task_id,a.name AS agent_name,(a.id IS NULL OR NOT a.enabled) AS read_only,
      (EXISTS(SELECT 1 FROM conversation_runs r WHERE r.conversation_id=c.id AND r.status IN ('queued','running'))
       OR rt.status IN ('pending','running')) IS TRUE AS running
      FROM conversations c LEFT JOIN agents a ON a.key=c.agent_key
      LEFT JOIN finding_retests rt ON rt.conversation_id=c.id LEFT JOIN findings f ON f.id=rt.finding_id
      WHERE COALESCE(c.task_id,f.task_id)=$1 AND (rt.id IS NULL OR finding_readable(f.id))
      ORDER BY c.pinned_at DESC NULLS LAST,c.updated_at DESC,c.id DESC`, [taskID]);
    return {conversations: rows.rows.map(conversationDTO)};
  });

  // Direct lookup also reaches older conversations outside the recent list limit.
  app.get('/api/conversations/:id', async req => {
    const id=Number((req.params as {id:string}).id);
    if(!Number.isSafeInteger(id)||id<1||!await conversationReadable(db(),id))throw Object.assign(new Error('会话不存在或不可读取'),{statusCode:404});
    const row=(await db().query(`SELECT c.*,a.name AS agent_name,(a.id IS NULL OR NOT a.enabled) AS read_only,
      (${independentConversationSQL}) AS independent,
      EXISTS(SELECT 1 FROM conversation_runs r WHERE r.conversation_id=c.id AND r.status IN ('queued','running')) AS running
      FROM conversations c LEFT JOIN agents a ON a.key=c.agent_key WHERE c.id=$1`,[id])).rows[0]!;
    if(row.agent_key==='pi'&&row.task_id==null&&!row.pi_options)row.pi_options=await service().pi.settings(row);
    return conversationDTO(row);
  });

  app.post('/api/conversations', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const key = body.agent_key === undefined ? 'pi' : typeof body.agent_key === 'string' ? body.agent_key.trim() : '';
    if (!key) return reply.code(400).send({ error: 'agent_key 不能为空' });
    const title = typeof body.title === 'string' ? body.title : '';
    const profile = body.llm_profile_id === null || body.llm_profile_id === undefined ? null : Number(body.llm_profile_id);
    if (profile !== null && (!Number.isSafeInteger(profile) || profile < 1)) return reply.code(400).send({ error: 'llm_profile_id 无效' });
    const taskID = body.task_id === null || body.task_id === undefined ? undefined : Number(body.task_id);
    if (taskID !== undefined && (!Number.isSafeInteger(taskID) || taskID < 1)) return reply.code(400).send({ error: 'task_id 无效' });
    if(body.pi_options!==undefined&&(key!=='pi'||taskID))return reply.code(400).send({error:'仅独立 PI 对话可选择工作目录和提示词'});
    const options=key==='pi'&&!taskID?await chatOptions(body.pi_options??{mode:'native'}):undefined;
    const created = options?await db().transaction(async tx=>{
      const row=await service().create(key,title,profile,undefined,tx);
      await tx.query('UPDATE conversations SET pi_options=$2 WHERE id=$1',[row.id,options]);
      return {...row,pi_options:options};
    }):await service().create(key, title, profile, taskID);
    return reply.code(201).send(conversationDTO(created));
  });

  app.get('/api/conversations/pi/workspaces',async()=>({roots:workspaceRoots()}));
  async function piID(params:unknown){
    const id=Number((params as {id:string}).id);
    if(!Number.isSafeInteger(id)||id<1||!await conversationReadable(db(),id)||
      !(await db().query(`SELECT 1 FROM conversations c JOIN agents a ON a.key=c.agent_key
        WHERE c.id=$1 AND c.agent_key='pi' AND c.task_id IS NULL AND a.enabled`,[id])).rowCount)
      throw Object.assign(new Error('独立 PI 会话不可用'),{statusCode:404});
    return id;
  }
  app.get('/api/conversations/:id/pi/system-prompt',async(req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    return service().pi.systemPrompt(await piID(req.params));
  });
  async function queueRunner(params:unknown,run?:unknown){
    const id=Number((params as {id:string}).id);
    if(!Number.isSafeInteger(id)||id<1||!await conversationReadable(db(),id))
      throw Object.assign(new Error('会话不存在或不可读取'),{statusCode:404});
    if(run!==undefined&&(!Number.isSafeInteger(Number(run))||Number(run)<1))
      throw Object.assign(new Error('回复编号无效'),{statusCode:400});
    return service().conversationInput(id,run===undefined?undefined:Number(run));
  }
  app.get('/api/conversations/:id/pi/queue',async req=>{
    const runner=await queueRunner(req.params,(req.query as {run_id?:string}).run_id);
    return runner?.conversationQueue()??{steering:[],followUp:[]};
  });
  app.delete('/api/conversations/:id/pi/queue',async req=>{
    const runner=await queueRunner(req.params,(req.query as {run_id?:string}).run_id);
    return runner?.conversationQueue(true)??{steering:[],followUp:[]};
  });
  app.post('/api/conversations/:id/pi/queue',async(req,reply)=>{
    const {mode,message,run_id}=(req.body??{}) as Record<string,unknown>;
    if((mode!=='steer'&&mode!=='followUp')||typeof message!=='string'||!message.trim()||message.length>100000)
      return reply.code(400).send({error:'无效的输入方式，或消息为空、过长'});
    const runner=await queueRunner(req.params,run_id);
    if(!runner)return reply.code(409).send({error:'当前没有可接收纠偏的独立对话回复'});
    return {status:await runner.queueConversationInput(mode,message)};
  });
  app.get('/api/conversations/:id/pi/branches',async req=>service().pi.branch(await piID(req.params)));
  app.post('/api/conversations/:id/pi/branches',async(req,reply)=>{
    const entry=(req.body as {entry_id?:unknown})?.entry_id;
    if(typeof entry!=='string'||!entry)return reply.code(400).send({error:'请选择历史消息'});
    const result=await service().pi.branch(await piID(req.params),entry);
    return reply.code(201).send({...result,conversation:conversationDTO(result.conversation!)});
  });

  app.patch('/api/conversations/:id/profile', async (req) => {
    const id = Number((req.params as { id: string }).id);
    const profile = (req.body as { llm_profile_id?: unknown } | null)?.llm_profile_id;
    if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error('conversation id 无效'), { statusCode: 400 });
    if (profile !== null && profile !== undefined && (!Number.isSafeInteger(Number(profile)) || Number(profile) < 1)) {
      throw Object.assign(new Error('llm_profile_id 无效'), { statusCode: 400 });
    }
    return service().setProfile(id, profile === null || profile === undefined ? null : Number(profile));
  });

  app.patch('/api/conversations/:id', async (req) => {
    const id = Number((req.params as { id: string }).id);
    const body = (req.body ?? {}) as { title?: unknown; pinned?: unknown };
    if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error('conversation id 无效'), { statusCode: 400 });
    if (body.title !== undefined && typeof body.title !== 'string') throw Object.assign(new Error('title 必须是字符串'), { statusCode: 400 });
    if (body.pinned !== undefined && typeof body.pinned !== 'boolean') throw Object.assign(new Error('pinned 必须是布尔值'), { statusCode: 400 });
    return conversationDTO(await service().update(id, { ...(body.title === undefined ? {} : { title: body.title as string }), ...(body.pinned === undefined ? {} : { pinned: body.pinned as boolean }) }));
  });

  app.delete('/api/conversations/:id', async (req) => service().remove(Number((req.params as { id: string }).id)));

  app.post('/api/conversations/delete/batch', async (req, reply) => {
    const ids = (req.body as { ids?: unknown } | null)?.ids;
    if (!Array.isArray(ids) || ids.length > 100 || ids.some((id) => !Number.isSafeInteger(Number(id)) || Number(id) < 1)) {
      return reply.code(400).send({ error: 'ids 必须是最多 100 个有效会话 ID' });
    }
    const items = [];
    for (const id of [...new Set(ids.map(Number))]) {
      try { const result=await service().remove(id); items.push({ id, ok: 'deleted' in result, ...result }); }
      catch (error) { items.push({ id, ok: false, error: error instanceof Error ? error.message : String(error) }); }
    }
    return { items };
  });

  app.get('/api/conversations/:id/messages/stream', async (req, reply) => {
    const id=Number((req.params as {id:string}).id);
    if (!Number.isSafeInteger(id)||id<1||!await conversationReadable(db(),id)) return reply.code(404).send({error:'conversation not found'});
    await serveActivityStream(db(),req,reply,'conversation',id);
  });

  app.get('/api/conversations/:id/messages', async (req) => {
    const id = Number((req.params as { id: string }).id);
    if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error('conversation id 无效'), { statusCode: 400 });
    const q = req.query as Record<string, string | undefined>;
    if (!await conversationReadable(db(),id)) throw Object.assign(new Error('conversation not found'), { statusCode: 404 });
    const forward = q.since !== undefined;
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 200));
    const cursor = Math.max(0, Number(forward ? q.since : q.before) || 0);
    const rows = await readActivityPage(db(),'conversation',`conversation_id=$1 AND ${forward ? 'id>$2' : '($2::bigint=0 OR id<$2)'}`,[id,cursor],forward?'ASC':'DESC',limit);
    const hasMore = rows.hasMore;
    const items = rows.rows.map(activity);
    if (!forward) items.reverse();
    const run = await db().query("SELECT status,CASE WHEN trigger_id IS NULL THEN id::text END AS interactive_run_id FROM conversation_runs WHERE conversation_id=$1 AND status IN ('queued','running') ORDER BY id DESC LIMIT 1", [id]);
    const retest = await db().query("SELECT status FROM finding_retests WHERE conversation_id=$1 AND status IN ('pending','running')", [id]);
    return { items, cursor: items.at(-1)?.id ?? cursor, interactive_run_id:run.rows[0]?.interactive_run_id??null, running: !!run.rowCount || !!retest.rowCount, status: run.rows[0]?.status ?? (retest.rowCount ? 'running' : 'idle'), hasMore };
  });

  app.get('/api/conversations/:id/messages/:seq', async (req) => {
    const p = req.params as { id: string; seq: string };
    if (!await conversationReadable(db(),Number(p.id))) throw Object.assign(new Error('conversation not found'), {statusCode:404});
    return readActivityContent(db(),'conversation','conversation_id=$1 AND id=$2',[Number(p.id),Number(p.seq)],req.query as Record<string,string>);
  });

  app.get('/api/conversations/:id/streams/:stream',async req=>{
    const p=req.params as {id:string;stream:string},id=Number(p.id);
    if(!await conversationReadable(db(),id))throw Object.assign(new Error('conversation not found'),{statusCode:404});
    return readSnapshotContent(db(),'conversation',id,p.stream,req.query as Record<string,string>);
  });

  app.post('/api/conversations/:id/messages', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const body = (req.body ?? {}) as { message?: unknown; attachments?: unknown;request_id?:unknown };
    const message = typeof body.message === 'string' ? body.message : '';
    const attachments = Array.isArray(body.attachments) ? body.attachments : [];
    if(body.request_id!==undefined&&(typeof body.request_id!=="string"||!/^[-a-zA-Z0-9:]{1,120}$/.test(body.request_id)))throw Object.assign(new Error("request_id 无效"),{statusCode:400});
    const result = await service().enqueue(id, message, attachments,body.request_id as string|undefined);
    return reply.code(202).send({ status: 'accepted', run_id: result.run_id });
  });

  app.post('/api/conversations/:id/stop', async (req) => {
    const id = Number((req.params as { id: string }).id);
    await service().assertWritable(id);
    return service().stop(id);
  });
}
