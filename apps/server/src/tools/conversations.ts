import {expandAssetScope} from '../db/asset-scope.js';
import {assetFilterProperties,assertNodeAsset} from '../db/asset-context.js';
import {hintTool} from './hints.js';
import {ToolResultError} from './errors.js';
import {reporterTrafficTools} from './reporter-traffic.js';
import {normalizeReproduction,prepareReproduction,attachStepTraffic,assembleReport,reproductionSchema,expandTrafficPackets,reportEvidenceIssues,type Reproduction} from '../evidence/reproduction.js';
import {reportSections,reportSectionsSchema} from '../evidence/report-sections.js';
import {requireTaskGoal} from "../agent/task-goal.js";
import type {ToolDefinition} from '@earendil-works/pi-coding-agent';
import {domainTool} from './define.js';
import type {ToolRunContext} from './context.js';
import type {Engine} from '../engine/engine.js';
import {findingEvidence} from '../evidence/store.js';
import {reporterFindingInput,REPORTER_PAGE_CHARACTERS} from '../evidence/reporter-input.js';

type FindingReadInput = {
  asset_id?:number;
  finding_id: number;
  id_kind?: 'finding' | 'node';
  offset?: number;
  evidence_version?: number;
  report_revision?: number;
};

async function readFindingRecord(ctx: ToolRunContext, taskID: number, input: FindingReadInput) {
  const idKind = input.id_kind ?? 'finding';
  if (!Number.isSafeInteger(input.finding_id) || input.finding_id < 1 || !['finding', 'node'].includes(idKind)) {
    throw new ToolResultError('无效的漏洞记录引用', { code: 'INVALID_FINDING_REFERENCE' });
  }
  const column = idKind === 'node' ? 'node_id' : 'id';
  const { rows } = await ctx.db.query(
    `SELECT * FROM findings WHERE ${column}=$1 AND ($2::bigint=0 OR task_id=$2) AND finding_readable(id) ORDER BY id LIMIT 2 FOR SHARE`,
    [input.finding_id, taskID],
  );
  if (rows.length === 1) return rows[0]!;
  if (rows.length > 1) {
    throw new ToolResultError('此节点关联多条可读记录', {
      code: 'FINDING_REFERENCE_AMBIGUOUS',
      read_options: rows.map(row => ({ finding_id: Number(row.id) })),
    });
  }

  // Resolve a possible namespace mistake only inside the current task. The
  // caller must select the canonical record explicitly before reading it.
  const suggestions = idKind === 'finding' && taskID > 0
    ? (await ctx.db.query(
        'SELECT id FROM findings WHERE node_id=$1 AND task_id=$2 AND finding_readable(id) ORDER BY id LIMIT 2',
        [input.finding_id, taskID],
      )).rows
    : [];
  if (suggestions.length) {
    throw new ToolResultError('此编号对应图谱节点', {
      code: 'FINDING_REFERENCE_IS_NODE',
      read_options: suggestions.map(row => ({ finding_id: Number(row.id) })),
    });
  }
  throw new ToolResultError('漏洞不存在或未获当前任务授权', {
    code: 'FINDING_REFERENCE_UNAVAILABLE', finding_id: input.finding_id,
  });
}

export function conversationDomainTools(ctx:ToolRunContext,engine:Pick<Engine,'admitTask'|'pause'|'notify'>|undefined,options:{profileID?:number;reportRunID?:number;pendingReports?:Set<number>;onSaved?:()=>void}={}){
 const tools:ToolDefinition[]=[],role=ctx.role,taskID=ctx.taskID,id=ctx.conversationID??0,profileID=options.profileID??0;
 tools.push(...reporterTrafficTools(ctx));
 const reads=new Map<number,{evidence:number;revision:number;ranges:Array<[number,number]>;total:number;complete:boolean}>();
 const pendingReports=options.pendingReports??new Set<number>(),onSaved=options.onSaved??(()=>{});
   if(engine){
    const make=(name:string,description:string,properties:Record<string,unknown>,run:(a:Record<string,unknown>)=>Promise<Record<string,unknown>>,required:string[]=[])=>domainTool({name,description,transactional:false,parameters:{type:'object',properties,required},run},ctx);
    tools.push(make('list_tasks','分页列出平台任务',{after_id:{type:'integer'}},async a=>({tasks:(await ctx.db.query('SELECT id,name,goal,status,paused,queued FROM tasks WHERE deleted_at IS NULL AND id>$1 ORDER BY id LIMIT 10',[Number(a.after_id)||0])).rows})),
     make('get_task','查询任务状态',{task_id:{type:'integer'}},async a=>({task:await ctx.db.tasks().getTask(Number(a.task_id))}),['task_id']),
     make('list_llm_profiles','列出可选模型，不返回密钥',{},async()=>({profiles:(await ctx.db.platform().listProfiles()).map(p=>({id:p.id,name:p.name,model:p.model}))})),
     make('spawn_task','按用户目标创建并启动任务',{description:{type:'string'},goal:{type:'string'},asset_ids:{type:'array',items:{type:'integer'}},company_ids:{type:'array',items:{type:'integer'}},execution_mode:{type:'string',enum:['managed','manual']},source_task_ids:{type:'array',items:{type:'integer'}},llm_profile_id:{type:'integer'},seed_first_intent:{type:'boolean'}},async a=>{
      const goal=requireTaskGoal(a.goal);
      const profile=Number(a.llm_profile_id)||profileID||0;
      const t=await ctx.db.tasks().createTaskWithOptions(String(a.description),goal,{initializeGoals:true,companyIDs:a.company_ids as number[]|undefined,executionMode:a.execution_mode==='manual'?'manual':'managed',assetIDs:a.asset_ids as number[]|undefined,sourceTaskIDs:a.source_task_ids as number[]|undefined,llmProfileIDs:profile?[profile]:[],seedFirstIntent:a.seed_first_intent===true});
      await ctx.db.query('UPDATE tasks SET parent_ref=$2 WHERE id=$1',[t.id,`conversation:${id}`]);await engine.admitTask(t.id,{decompose:{description:t.description}});return {task:t};
     },['description','goal']),
     make('pause_task','暂停指定任务',{task_id:{type:'integer'}},async a=>{const n=Number(a.task_id);await ctx.db.tasks().applyTaskPause(n);const result=await engine.pause(n);return {task_id:n,status:result.status,command_id:result.command_id};},['task_id']),
     make('resume_task','恢复指定任务并返回实际准入状态',{task_id:{type:'integer'}},async a=>{const n=Number(a.task_id);await engine.admitTask(n);return {task:await ctx.db.tasks().getTask(n)};},['task_id']),
     hintTool({...ctx,hooks:{...ctx.hooks,platform:engine}}));
   }
   {
     const reporter=role==='reporter';
     tools.push(domainTool<FindingReadInput>({name:'get_finding',description:'读取漏洞、证据版本及绑定；报告正文使用 offset 续读。',readOnly:true,parameters:{type:'object',properties:{asset_id:assetFilterProperties.asset_id,finding_id:{type:'integer',minimum:1},id_kind:{type:'string',enum:['finding','node'],default:'finding'},offset:{type:'integer',minimum:0,description:'Unicode 字符偏移；将返回的 next 原样续读以保留版本'},evidence_version:{type:'integer',minimum:0,description:'续读使用返回的证据版本'},report_revision:{type:'integer',minimum:0,description:'续读使用返回的报告版本'}},required:['finding_id'],dependencies:{evidence_version:['report_revision'],report_revision:['evidence_version']}},async run(a,c){return c.db.transaction(async db=>{c={...c,db};
     const f=await readFindingRecord(c,taskID,a);
     if(a.asset_id!==undefined){
      const assetContext={db:c.db,taskID:c.taskID||Number(f.task_id)};
      const ids=await expandAssetScope(assetContext.db,assetContext.taskID,[a.asset_id]);
      if(!(Array.isArray(f.asset_ids)&&f.asset_ids.some(id=>ids.includes(Number(id)))))await assertNodeAsset(assetContext,Number(f.node_id),a.asset_id);
     }
     if(role==='reporter'&&(!f.report||f.report_evidence_version==null||Number(f.report_evidence_version)!==Number(f.evidence_version)))pendingReports.add(Number(f.id));
     const prior=reads.get(Number(f.id));
     if((a.evidence_version!==undefined&&a.evidence_version!==Number(f.evidence_version))||
       (a.report_revision!==undefined&&a.report_revision!==Number(f.report_revision))||
       ((a.offset??0)>0&&prior&&(prior.evidence!==Number(f.evidence_version)||prior.revision!==Number(f.report_revision)))){
       reads.delete(Number(f.id));
       throw new ToolResultError('证据或报告版本已变化；按 read_options 从第一页重新读取，不沿用旧偏移。',{
         code:'FINDING_READ_VERSION_CHANGED',read_options:[{finding_id:Number(f.id),offset:0,evidence_version:Number(f.evidence_version),report_revision:Number(f.report_revision)}],
       });
     }
     const evidence=await findingEvidence(c.db,Number(f.id));
     const pageSize=reporter?REPORTER_PAGE_CHARACTERS:1500;
     const body=Array.from(reporter?reporterFindingInput(f,evidence):JSON.stringify(f)),off=Math.max(0,a.offset??0),end=Math.min(body.length,off+pageSize);
     const read=prior&&prior.evidence===Number(f.evidence_version)&&prior.revision===Number(f.report_revision)&&prior.total===body.length?prior:{evidence:Number(f.evidence_version),revision:Number(f.report_revision),ranges:[] as Array<[number,number]>,total:body.length,complete:false};
     read.ranges.push([Math.min(off,body.length),end]);read.ranges.sort((x,y)=>x[0]-y[0]);let covered=0;for(const [start,stop] of read.ranges){if(start>covered)break;covered=Math.max(covered,stop);}read.complete=covered>=body.length;reads.set(Number(f.id),read);
     return {finding_id:Number(f.id),evidence_version:Number(f.evidence_version),report_revision:Number(f.report_revision),read_complete:read.complete,content:body.slice(off,end).join(''),next_offset:end<body.length?end:null,offset_unit:'unicode',...(end<body.length?{next:{finding_id:Number(f.id),...(a.asset_id!==undefined?{asset_id:a.asset_id}:{}),offset:end,evidence_version:Number(f.evidence_version),report_revision:Number(f.report_revision)}}:{}),...(reporter?{content_format:'finding_with_traffic_evidence'}:{evidence})};
    });}},ctx) as never,domainTool<{finding_id:number;evidence_version:number;report?:string;report_revision?:number;report_sections?:unknown;reproduction?:unknown}>({name:'update_finding_report',transactional:false,description:'先读完漏洞证据，再带版本保存精简自然语言报告。HTTP 请求引用完整报文，响应仅展示真实状态行、Header 和关键正文；用 traffic_id 与 response_excerpts 引用原文，完整包由平台保存并支持下载；缺失说明，不补造。',parameters:{
      type:'object',
      properties:{
        finding_id:{type:'integer',minimum:1},
        evidence_version:{type:'integer',minimum:0},
        ...(!reporter?{report:{type:'string',pattern:'\\S',description:'兼容旧报告；优先提交 report_sections'}}:{}),
        report_revision:{type:'integer',minimum:0,description:'get_finding 返回的报告版本'},
        report_sections:reportSectionsSchema(reporter),
        reproduction:reproductionSchema,
      },
      required:['finding_id','evidence_version',...(reporter?['report_revision','report_sections']:[])],
      ...(reporter?{additionalProperties:false}:{anyOf:[{required:['report_sections']},{required:['report']}]}),
    },async run(a,c){
     const sections=reporter||a.report_sections!==undefined?reportSections(a.report_sections,reporter):null;
     if(reporter&&a.report_revision===undefined)throw new Error('需要 get_finding 返回的 report_revision');
     if(sections ? !sections.description.trim() : !a.report?.trim())
       throw new Error('需要非空 report_sections.description 或兼容的非空 report');
     const saved=await c.db.transaction(async db=>{await c.hooks.assertOwnership?.(db);c={...c,db};
     const seen=reads.get(a.finding_id);
     if(!seen)throw new Error('必须先 get_finding 读取证据及报告版本');
     if(!seen.complete)throw new Error('漏洞内容尚未读完，请按 get_finding 的 next_offset 续读；分段预览不等于全文已读');
     const f=(await c.db.query('SELECT * FROM findings WHERE id=$1 AND ($2::bigint=0 OR task_id=$2) AND finding_readable(id) FOR UPDATE',[a.finding_id,taskID])).rows[0];
     if(!f||Number(f.evidence_version)!==a.evidence_version||Number(f.report_revision)!==seen.revision||
        (a.report_revision!==undefined&&a.report_revision!==seen.revision)||seen.evidence!==a.evidence_version)throw new Error('证据或报告版本已变化，请重新读取');
     const proposed=a.reproduction===undefined?undefined:normalizeReproduction(a.reproduction);
     if(reporter&&proposed!==undefined){
      const previous=f.reproduction as Reproduction|null;
      const ids=new Set(proposed?.steps.map(step=>step.id));
      const missing=previous?.steps.filter(step=>!ids.has(step.id)).map(step=>step.id)??[];
      if(missing.length)throw new ToolResultError('生成报告不能删除已有复现步骤；请保留步骤 ID，更新对应说明。仅修改正文时省略 reproduction。',{
       code:'REPORT_STEPS_REMOVED',missing_step_ids:missing,
      });
     }
     const repro=proposed===undefined?await expandTrafficPackets(c.db,structuredClone(f.reproduction) as Reproduction|null,Number(f.task_id)):await prepareReproduction(c.db,proposed,{taskID:Number(f.task_id),evidence:String(f.evidence),findingNodeID:Number(f.node_id)},true);
     if(a.reproduction!==undefined){
      if(reporter&&!await c.db.platform().getBool('agent_traffic_binding',true)){
       const existing=new Set((await findingEvidence(c.db,a.finding_id)).bindings.map(binding=>binding.snapshot.id));
       if(repro?.steps.some(step=>step.traffic_id&&!existing.has(step.traffic_id)))
        throw new ToolResultError('Reporter 绑定已关闭，请使用已绑定流量或由用户在漏洞详情绑定。',{code:'REPORT_TRAFFIC_BINDING_DISABLED'});
      }
      await attachStepTraffic(c.db,a.finding_id,Number(f.task_id),repro);
     }
     const proofIDs=(await findingEvidence(c.db,a.finding_id)).bindings.filter(binding=>binding.role==='proof').map(binding=>binding.snapshot.id);
     const issues=reportEvidenceIssues(repro,proofIDs);
     const version=Number((await c.db.query('SELECT evidence_version FROM findings WHERE id=$1',[a.finding_id])).rows[0]!.evidence_version);
     const report=sections?assembleReport({...f,report_sections:sections,reproduction:repro,report_evidence_version:version,evidence_version:version,report_evidence_issues:issues}):a.report!;
     const revision=Number(f.report_revision)+1;
     await c.db.query('UPDATE findings SET report=$2,report_sections=$3,reproduction=$4,report_evidence_version=$5,report_revision=report_revision+1 WHERE id=$1',[a.finding_id,report,sections,repro,version]);
     if(options.reportRunID)await c.db.query(`UPDATE finding_report_jobs SET saved_report_revision=$4,saved_evidence_version=$5
      WHERE finding_id=$1 AND conversation_id=$2 AND run_id=$3`,[a.finding_id,id,options.reportRunID,revision,version]);
     return {saved:true,complete:issues.length===0,issues,finding_id:a.finding_id,report_revision:revision,evidence_version:version};
     });pendingReports.delete(a.finding_id);onSaved();return saved;
    }},ctx) as never);
   }

 return tools;
}
