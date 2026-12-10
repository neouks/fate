import type {FastifyInstance} from 'fastify';
import {READABLE_FINDINGS} from './finding-projection.js';

export function registerDashboardRoutes(app:FastifyInstance){
 app.get('/api/dashboard/activity',async(req,reply)=>{
  const task=Number((req.query as {task?:string}).task);
  if(!Number.isSafeInteger(task)||task<1)return reply.code(400).send({error:'无效任务'});
  const owner=(await app.db.query('SELECT exploration_id FROM tasks WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL',[task])).rows[0];
  if(!owner)return reply.code(404).send({error:'任务不存在'});
  const rows=(await app.db.query(`SELECT id,worker,kind,tool,left(summary,400) summary,created_at,is_error FROM activity
   WHERE exploration_id=$1 AND (kind<>'round' OR worker='planner') AND exploration_activity_readable($1,node_id,metadata)
   ORDER BY id DESC LIMIT 30`,[owner.exploration_id])).rows;
  return {items:rows.map(r=>({seq:Number(r.id),worker:r.worker==='main'?'mainagent':r.worker,kind:r.kind,tool:r.tool,
   summary:r.summary,ts:r.created_at,is_error:r.is_error}))};
 });
 app.get('/api/dashboard/overview',async()=>{
  const db=app.db;
  const [findings,assets,profiles,capture,active]=await Promise.all([
   db.query(`WITH visible AS MATERIALIZED (
    SELECT id,node_id,task_id,vulnclass,name,severity,status,left(summary,600) summary,created_at FROM ${READABLE_FINDINGS} f
   ) SELECT count(*)::int total,
    json_build_object('critical',count(*) FILTER(WHERE severity='critical'),'high',count(*) FILTER(WHERE severity='high'),
     'medium',count(*) FILTER(WHERE severity='medium'),'low',count(*) FILTER(WHERE severity='low')) by_severity,
    COALESCE((SELECT json_agg(r) FROM (
     SELECT COALESCE(v.node_id,v.id)::text id,CASE WHEN v.id>0 THEN v.id::text END finding_id,v.task_id::text,
      v.name,v.vulnclass,v.severity,v.status,v.summary,v.created_at ts,left(t.description,160) task_description
     FROM visible v LEFT JOIN tasks t ON t.id=v.task_id ORDER BY v.created_at DESC,v.id DESC LIMIT 8
    ) r),'[]'::json) items FROM visible`),
   db.query('SELECT type,count(*)::int n FROM assets GROUP BY type'),
   db.query('SELECT id,model,is_default FROM llm_profiles ORDER BY id'),
   db.platform().getBool('traffic_capture',true),
   db.platform().activeProfile(),
  ]);
  return {findings:findings.rows[0],asset_counts:Object.fromEntries(assets.rows.map(r=>[String(r.type),Number(r.n)])),
   profiles:profiles.rows,traffic_capture:capture,llm_configured:active!==null};
 });
}
