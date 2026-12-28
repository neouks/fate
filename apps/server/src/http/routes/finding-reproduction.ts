import {randomUUID,createHash} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {cleanupOrphanBlobs,putBlob,readBlob} from '../../evidence/blobs.js';
import {assembleReport,isCompleteReport,reportEvidenceIssues,projectReportReproduction,type Reproduction} from '../../evidence/reproduction.js';
import {reportSectionIssues} from '../../evidence/report-sections.js';
import {findingEvidence,unbindEvidence} from '../../evidence/store.js';
import {reportPacketImages,renderReportPacketImage} from '../../evidence/report-packet-image.js';
import {hasHttpPacket} from '../../evidence/report-http.js';
const error=(m:string,statusCode=400)=>Object.assign(new Error(m),{statusCode});

export function reportJobState(job:Record<string,unknown>|undefined,finding:Record<string,unknown>,issues=reportEvidenceIssues(finding.reproduction as Reproduction|null)){
 if(!job||job.status!=='completed')return job;
 let failure='';
 if(job.receipt_required===true){
  if(job.saved_report_revision==null||Number(job.saved_report_revision)<=Number(job.report_revision)||
     job.saved_evidence_version==null||Number(job.saved_evidence_version)<Number(job.evidence_version))
   failure='本次生成未收到对应漏洞的报告保存回执';
 }else if(Number(finding.report_revision)<=Number(job.report_revision)){
  failure='本次生成未保存新的报告';
 }
 const isCurrent=job.saved_report_revision==null||Number(finding.report_revision)===Number(job.saved_report_revision);
 if(isCurrent&&finding.report_sections&&reportSectionIssues(finding.report_sections).length)
  failure='已保存内容含空白或测试占位字段，请重新生成实际报告';
 if(failure)return {...job,status:'failed',error:failure};
 if(!isCurrent||Number(finding.report_evidence_version)!==Number(finding.evidence_version))return {...job,status:'stale',error:''};
 return issues.length?{...job,status:'incomplete',error:''}:job;
}
export function registerFindingReproductionRoutes(app:FastifyInstance){
 const db=app.db,base='/api/exploration/findings/:id';
 const owner=async(id:string,context?:string,write=false)=>{
  const f=(await db.query('SELECT * FROM findings WHERE id=$1 AND finding_readable(id)',[Number(id)])).rows[0];if(!f)throw error('漏洞不存在或不可访问',404);
  if(context&&Number(context)!==Number(f.task_id)){
   if(write||!(await db.query('SELECT 1 FROM task_relations WHERE task_id=$1 AND source_task_id=$2',[Number(context),f.task_id])).rowCount)throw error('来源任务漏洞只读或不可访问',403);
  }return f;
 };
 app.get(base+'/reproduction',async req=>{
  const f=await owner((req.params as {id:string}).id,(req.query as {context_task?:string}).context_task);
  const attached=(await db.query('SELECT id,step_id,mime,caption,position FROM finding_step_images WHERE finding_id=$1 ORDER BY position,id',[f.id])).rows;
  const traffic=await findingEvidence(db,Number(f.id));
  const reproduction=await projectReportReproduction(db,f.reproduction as Reproduction|null,Number(f.task_id));
  const images=[...reportPacketImages(String(f.id),reproduction).map(entry=>entry.image),...attached];
  const report_issues=reportEvidenceIssues(reproduction,traffic.bindings.filter(binding=>binding.role==='proof').map(binding=>binding.snapshot.id));
  const job=reportJobState((await db.query(`SELECT j.id,j.conversation_id,j.created_at,j.report_revision,j.evidence_version,
   j.receipt_required,j.saved_report_revision,j.saved_evidence_version,r.status,r.error
   FROM finding_report_jobs j LEFT JOIN conversation_runs r ON r.id=j.run_id WHERE j.finding_id=$1 ORDER BY j.id DESC LIMIT 1`,[f.id])).rows[0],f,report_issues);
  return {reproduction,report_sections:f.report_sections,report_revision:Number(f.report_revision),evidence_version:Number(f.evidence_version),images,job,report_issues,traffic:traffic.bindings,
   report_complete:isCompleteReport(f,report_issues),
   markdown:assembleReport({...f,reproduction,report_evidence_issues:report_issues},images as never)};
 });
 app.delete(base+'/traffic-bindings/:traffic',async req=>{
  const {id,traffic}=req.params as {id:string;traffic:string};
  const f=await owner(id,(req.query as {context_task?:string}).context_task,true);
  const b=(req.body??{}) as {evidence_version:number};
  if(!Number.isSafeInteger(b.evidence_version)||b.evidence_version<0)throw error('需要有效证据版本');
  return unbindEvidence(db,Number(f.id),traffic,Number(f.task_id),b.evidence_version);
 });
 app.post(base+'/analyze',async(req,reply)=>{
  const p=req.params as {id:string};await owner(p.id,(req.query as {context_task?:string}).context_task,true);
  const job=await db.transaction(async tx=>{
   const f=(await tx.query('SELECT * FROM findings WHERE id=$1 FOR UPDATE',[p.id])).rows[0]!;
   const active=(await tx.query(`SELECT j.* FROM finding_report_jobs j LEFT JOIN conversation_runs r ON r.id=j.run_id WHERE j.finding_id=$1 AND (r.status IN ('queued','running') OR (j.run_id IS NULL AND j.created_at>now()-interval '1 minute')) ORDER BY j.id DESC LIMIT 1`,[f.id])).rows[0];if(active)return active;
   const triggered=(await tx.query(`SELECT r.id,r.conversation_id FROM conversation_runs r JOIN conversations c ON c.id=r.conversation_id WHERE c.agent_key='reporter' AND r.status IN ('queued','running') AND EXISTS(SELECT 1 FROM agent_trigger_events e WHERE e.event_key=ANY(r.event_keys) AND e.kind='finding' AND (e.payload->>'finding_id')::bigint=$1) ORDER BY r.id LIMIT 1`,[f.id])).rows[0];
   if(triggered)return (await tx.query('INSERT INTO finding_report_jobs(finding_id,conversation_id,run_id,evidence_version,report_revision) VALUES($1,$2,$3,$4,$5) ON CONFLICT(finding_id,run_id) DO UPDATE SET finding_id=EXCLUDED.finding_id RETURNING *',[f.id,triggered.conversation_id,triggered.id,f.evidence_version,f.report_revision])).rows[0]!;
   const c=await app.engine.conversations.create('reporter',`整理漏洞 #${f.id}`,null,Number(f.task_id),tx);
   const run=await app.engine.conversations.enqueue(Number(c.id),`请仅依据漏洞 #${f.id} 已保存的材料，用简明中文整理并保存完整报告。材料不足时如实说明，禁止发起新操作。`,[],randomUUID(),tx);
   return (await tx.query('INSERT INTO finding_report_jobs(finding_id,conversation_id,run_id,evidence_version,report_revision) VALUES($1,$2,$3,$4,$5) RETURNING *',[f.id,c.id,run.run_id,f.evidence_version,f.report_revision])).rows[0]!;
  });if(typeof app.engine.conversations.pump==='function')void app.engine.conversations.pump().catch(()=>{});return reply.code(202).send(job);
 });
 app.post(base+'/images',async(req,reply)=>{
  const p=req.params as {id:string},q=req.query as {context_task?:string;step_id?:string};await owner(p.id,q.context_task,true);
  const file=await req.file({limits:{fileSize:10*1024*1024,files:1}});if(!file)throw error('需要图片');
  const bytes=await file.toBuffer();
  const mime=bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))?'image/png':bytes[0]===255&&bytes[1]===216&&bytes[2]===255?'image/jpeg':/^GIF8[79]a/.test(bytes.subarray(0,6).toString())?'image/gif':bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP'?'image/webp':null;
  if(!mime||bytes.length<20||(mime==='image/png'&&(!bytes.subarray(12,16).equals(Buffer.from('IHDR'))||!bytes.subarray(-8,-4).equals(Buffer.from('IEND'))))||(mime==='image/jpeg'&&(bytes.at(-2)!==255||bytes.at(-1)!==217))||(mime==='image/webp'&&bytes.readUInt32LE(4)+8!==bytes.length))throw error('仅接受完整 PNG/JPEG/GIF/WebP 图片');
  if(mime==='image/png'&&bytes.length>=24&&(bytes.readUInt32BE(16)*bytes.readUInt32BE(20)>64000000))throw error('图片尺寸过大');
  const hash=createHash('sha256').update(bytes).digest('hex');
  try{const saved=await db.transaction(async tx=>{
   const f=(await tx.query('SELECT reproduction FROM findings WHERE id=$1 AND finding_readable(id) FOR UPDATE',[p.id])).rows[0];if(!f)throw error('漏洞不可访问',404);
   if(q.step_id&&!(f.reproduction as {steps?:Array<{id:string}>})?.steps?.some(s=>s.id===q.step_id))throw error('步骤不存在');
   await putBlob(tx,bytes);
   return (await tx.query(`INSERT INTO finding_step_images(id,finding_id,step_id,blob_hash,mime,position) VALUES($1,$2,$3,$4,$5,COALESCE((SELECT max(position)+1 FROM finding_step_images WHERE finding_id=$2),0)) RETURNING id,step_id,mime,caption,position`,[randomUUID(),p.id,q.step_id??null,hash,mime])).rows[0];});return reply.code(201).send(saved);
  }catch(e){await cleanupOrphanBlobs(db,[hash]);throw e;}
 });
 app.get(base+'/images/:image',async(req,reply)=>{
  const p=req.params as {id:string;image:string};
  const f=await owner(p.id,(req.query as {context_task?:string}).context_task);
  const prefix=`packet-${f.id}-`;
  if(p.image.startsWith(prefix)){
   const number=p.image.slice(prefix.length);
   const step=/^[1-9]\d*$/.test(number)?(f.reproduction as Reproduction|null)?.steps[Number(number)-1]:undefined;
   if(!step||(!step.traffic_id&&(!step.verified||!hasHttpPacket(step.request,step.response))))throw error('图片不存在',404);
   const bytes=await renderReportPacketImage(db,Number(f.task_id),step);
   return reply.type('image/png').header('X-Content-Type-Options','nosniff').header('Cache-Control','private, no-store').send(bytes);
  }
  if(p.image.startsWith('packet-'))throw error('图片不存在',404);
  const img=(await db.query('SELECT * FROM finding_step_images WHERE finding_id=$1 AND id=$2',[p.id,p.image])).rows[0];if(!img)throw error('图片不存在',404);
  return reply.type(String(img.mime)).header('X-Content-Type-Options','nosniff').header('Cache-Control','private, no-store').send(await readBlob(db,String(img.blob_hash)));
 });
 for(const method of ['PATCH','DELETE'] as const)app.route({method,url:base+'/images/:image',handler:async req=>{
  const p=req.params as {id:string;image:string};const f=await owner(p.id,(req.query as {context_task?:string}).context_task,true),b=(req.body??{}) as {caption?:string;step_id?:string|null;position?:number};
  if(b.step_id&&!(f.reproduction as {steps?:Array<{id:string}>})?.steps?.some(s=>s.id===b.step_id))throw error('步骤不存在');
  if(b.caption!==undefined&&(typeof b.caption!=='string'||b.caption.length>2000))throw error('图注过长');if(b.position!==undefined&&(!Number.isSafeInteger(b.position)||b.position<0))throw error('无效排序');
  return db.transaction(async tx=>{
   await tx.query('SELECT id FROM findings WHERE id=$1 FOR UPDATE',[p.id]);
   if(b.position!==undefined){const ids=(await tx.query('SELECT id FROM finding_step_images WHERE finding_id=$1 ORDER BY position,id',[p.id])).rows.map(r=>String(r.id));if(!ids.includes(p.image))throw error('图片不存在',404);ids.splice(ids.indexOf(p.image),1);ids.splice(Math.min(b.position,ids.length),0,p.image);for(const [position,id] of ids.entries())await tx.query('UPDATE finding_step_images SET position=$2 WHERE id=$1',[id,position]);}
   const result=method==='DELETE'?await tx.query('DELETE FROM finding_step_images WHERE finding_id=$1 AND id=$2 RETURNING id',[p.id,p.image]):await tx.query('UPDATE finding_step_images SET caption=COALESCE($3,caption),step_id=CASE WHEN $4 THEN $5 ELSE step_id END WHERE finding_id=$1 AND id=$2 RETURNING id',[p.id,p.image,b.caption??null,'step_id' in b,b.step_id??null]);if(!result.rowCount)throw error('图片不存在',404);return {saved:true};
  });
 }});
}
