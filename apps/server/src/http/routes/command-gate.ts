import type {FastifyInstance} from 'fastify';
import {BUILTIN_GATE_RULES,evaluateGate,validateGateConfig} from '../../safety/command-gate-policy.js';
import {readGateConfig,expireGateApprovals,decideGateApproval} from '../../safety/command-gate.js';

export function registerCommandGateRoutes(app:FastifyInstance){
  app.get('/api/command-gate',async()=>({...await readGateConfig(app.db),builtins:BUILTIN_GATE_RULES,profiles:(await app.db.platform().listProfiles()).map(p=>({id:p.id,name:p.name,model:p.model}))}));
  app.put('/api/command-gate',{bodyLimit:1024*1024},async(req,reply)=>{
    const body=req.body as {revision?:unknown;config?:unknown}|undefined;
    if(!Number.isInteger(body?.revision))return reply.code(400).send({error:'缺少配置版本，请刷新后重试'});
    const config=validateGateConfig(body?.config);
    if(config.review?.profileID&&!await app.db.platform().profileByID(config.review.profileID))return reply.code(400).send({error:'审查模型不存在'});
    const saved=await app.db.query(`UPDATE command_gate_config SET config=$1::jsonb,revision=revision+1,updated_at=now()
      WHERE singleton=true AND revision=$2 RETURNING revision`,[JSON.stringify(config),body?.revision]);
    if(!saved.rowCount)return reply.code(409).send({error:'门禁配置已被其他页面修改，请刷新后重试'});
    return {revision:Number(saved.rows[0]!.revision),config,builtins:BUILTIN_GATE_RULES};
  });
  app.post('/api/command-gate/test',{bodyLimit:1024*1024},async(req,reply)=>{
    const b=req.body as {config?:unknown;toolName?:unknown;args?:unknown}|undefined;
    if(typeof b?.toolName!=='string'||b.toolName.length>200||!b.toolName||!b.args||typeof b.args!=='object'||Array.isArray(b.args))
      return reply.code(400).send({error:'请输入工具名称与 JSON 对象参数'});
    const config=validateGateConfig(b.config);
    const match=evaluateGate(config,{toolName:b.toolName,args:b.args as Record<string,unknown>});
    return {blocked:!!match,match:match??null,executed:false,model_review_required:config.enabled&&!match&&config.review?.enabled===true};
  });
  app.get('/api/command-gate/events',async(req,reply)=>{
    await expireGateApprovals(app.db);
    const q=req.query as Record<string,string>;
    const page=Number(q.page??1),size=20;
    if(!Number.isSafeInteger(page)||page<1||page>100000)return reply.code(400).send({error:'无效页码'});
    const search=(q.search??'').slice(0,200),rule=(q.rule??'').slice(0,100);
    const status=(q.status??'').slice(0,20);
    if(status&&!['pending','allowed','denied','timeout','cancelled'].includes(status))return reply.code(400).send({error:'无效状态'});
    const filter=`WHERE ($5='' OR e.status=$5) AND ($1='' OR strpos(lower(e.tool_name||' '||e.role||' '||e.rule_name),lower($1))>0)
      AND ($2='' OR e.rule_id=$2)`;
    const items=await app.db.query(`SELECT e.id,e.created_at,e.task_id,e.conversation_id,e.role,e.tool_name,e.tool_call_id,e.rule_id,e.rule_name,e.reason,e.revision,e.source,e.decision,e.status,e.execution_status,e.task_mode,e.profile_id,e.model,e.expires_at,t.name AS task_name,c.title AS conversation_title FROM command_gate_events e
      LEFT JOIN tasks t ON t.id=e.task_id LEFT JOIN conversations c ON c.id=e.conversation_id
      ${filter} ORDER BY e.id DESC LIMIT $3 OFFSET $4`,[search,rule,size,(page-1)*size,status]);
    const total=await app.db.query(`SELECT count(*)::int AS count FROM command_gate_events e ${filter.replaceAll('$5','$3')}`,[search,rule,status]);
    return {items:items.rows,total:total.rows[0]!.count,page,page_size:size};
  });
  app.get('/api/command-gate/events/:id',async(req,reply)=>{
    const {id}=req.params as {id:string};
    if(!/^\d{1,18}$/.test(id))return reply.code(400).send({error:'无效记录 ID'});
    await expireGateApprovals(app.db);
    const row=(await app.db.query('SELECT * FROM command_gate_events WHERE id=$1',[id])).rows[0];
    if(!row)return reply.code(404).send({error:'审计记录不存在'});
    return row;
  });
  app.post('/api/command-gate/events/:id/decide',async(req,reply)=>{
    const {id}=req.params as {id:string};const {allow}=(req.body??{}) as {allow?:unknown};
    if(!/^\d{1,18}$/.test(id)||typeof allow!=='boolean')return reply.code(400).send({error:'请输入有效审批决定'});
    if(!await decideGateApproval(app.db,id,allow))return reply.code(409).send({error:'审批已处理、超时或执行器已结束，请刷新'});
    return {ok:true};
  });

}
