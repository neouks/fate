import {readWindowCursor,windowCursor} from './window-cursor.js';
import {evidenceScopePreview,EVIDENCE_INTERPRETATION} from '../evidence/fact-integrity.js';
import {contextQueryProperties,contextQueryGroups,CONTEXT_SEARCH_MATCHES,READABLE_DOCUMENT,type SearchMatch,type SearchTopic} from './context-search-query.js';
import {assetScopeSummary} from '../db/asset-scope.js';
import {ASSET_CONTEXT_GUIDANCE,currentAssetFocus,contextAssetBindings,contextAssetSummary,resolveAssetFilter,assetFilterProperties,assertNodeAsset} from '../db/asset-context.js';
import {contextEvidence} from './context-evidence.js';
import {unicodeLength,unicodeSlice} from '../unicode.js';
import {ReadSelectionRequired,ReadVersionChanged,ReadViewUnavailable,fieldReadOptions,type ReadCoordinate} from './read-coordinate.js';
import {contextNeeds} from '../agent/context-needs.js';
import {readOperations} from '../db/operation-journal.js';
import {boundedContextPage,contextNode,contextNodeString,contextRelations} from './context-pages.js';
import {ownObservations} from '../db/worker-drafts.js';
import {createHash} from 'node:crypto';
import type {ToolRunContext} from './context.js';
import {domainTool} from './define.js';
import {ToolResultError} from './errors.js';
import {readableTaskSQL,graphSources,resolveGraphNode,authorizedNodes} from '../db/graph_view.js';
import {nodeDetailTool} from './graph.js';
import {progressSummary,resultSummary,stopSummary,retryAttemptSummary} from '../agent/context-projection.js';
import {searchPlannerHistory,getPlannerHistory,getPlannerHistoryContent,getPlannerDispatchOutput,PLANNER_HISTORY_ROLES} from './planner-history.js';

interface Search {match?:SearchMatch;topic?:SearchTopic;observation_type?:string;scope?:'current_assets'|'task';source?:'graph'|'planner_session'|'operations'|'needs';q?:string;types?:string[];roles?:string[];include_content?:boolean;state?:string;asset_id?:number;intent_id?:number;task_id?:number;limit?:number;cursor?:string;}
const graphOnlySearchFields = ['q', 'types', 'state', 'match', 'topic', 'observation_type'] as const;
const historyExcludedFields = ['types', 'state', 'asset_id', 'intent_id', 'scope', 'match', 'topic', 'observation_type'] as const;

function validateSearchFilters(args: Search) {
  const excluded = args.source === 'planner_session' ? historyExcludedFields :
    args.source === 'needs' || args.source === 'operations' ? graphOnlySearchFields : [];
  const fields = excluded.filter(key => Object.hasOwn(args, key));
  if (fields.length) throw new ToolResultError(`source=${args.source} 不支持字段：${fields.join('、')}`, {
    error_code: 'CONTEXT_SEARCH_UNSUPPORTED_FIELDS', fields,
  });
}

export async function searchContext(c:ToolRunContext,args:Search) {
  validateSearchFilters(args);
  await recallPermission(c,'context_search');
  if(args.roles!==undefined&&args.source!=='planner_session')throw new Error('roles 仅适用于 source=planner_session；图节点类型使用 types');
  if(args.include_content!==undefined&&args.source!=='planner_session')throw new Error('include_content 仅适用于 source=planner_session');
  if(args.source==='needs'){
    if(args.task_id&&args.task_id!==c.taskID)throw new Error('上下文清单仅限当前任务');
    const page=await contextNeeds(c,{asset_id:args.asset_id,scope:args.scope,intent_id:args.intent_id,limit:args.limit,cursor:args.cursor});
    return {...page,has_more:page.next_cursor!==null};
  }
  if(args.source==='operations'){
    if(args.task_id&&args.task_id!==c.taskID)throw new Error('操作记录仅限当前任务');
    const page=await readOperations(c,{asset_id:args.asset_id,scope:args.scope,intent_id:args.intent_id,after:args.cursor?Number(args.cursor):undefined,limit:args.limit});
    return {...page,has_more:page.next_cursor!==null,next_cursor:page.next_cursor===null?null:String(page.next_cursor),detail_tool:'context_get'};
  }
  if(args.source==='planner_session')return searchPlannerHistory(c,args);
  if(args.source!==undefined&&args.source!=='graph')throw new Error('未知上下文来源');
  args={...args,q:args.q?.trim()};
  if(Array.from(args.q??'').length>200)throw new Error('q 最多 200 字符');
  const source=args.task_id&&args.task_id!==c.taskID?(await graphSources(c.db,c.taskID)).find(s=>s.taskID===args.task_id):{taskID:c.taskID,expID:c.expID};
  if(!source)throw new Error('仅可检索本任务及直接来源任务');
  if(args.scope!==undefined&&!['current_assets','task'].includes(args.scope))throw new Error('未知检索范围');
  // Explicit assets, intents, source tasks and activity searches keep their
  // requested scope. Unqualified graph reads default to the active assets.
  const focused=args.asset_id===undefined&&!args.types?.includes('activity')&&
    (args.scope==='current_assets'||args.scope!=='task'&&args.intent_id===undefined&&args.task_id===undefined&&['planner','worker'].includes(c.role));
  const focus=focused?await currentAssetFocus(c):undefined;
  const assetIDs=args.asset_id!==undefined?await resolveAssetFilter(c,{asset_id:args.asset_id}):focus?.asset_ids;
  if(args.types?.includes('activity')){
    if(args.match!==undefined||args.topic!==undefined||args.observation_type!==undefined)throw new Error('activity 不支持 match/topic/observation_type；请用 graph 查询事实与发现');
    return searchActivitiesAndNodes(c,args);
  }
  const groups=contextQueryGroups(args);
  let types=[...new Set(args.types??['fact','finding','intent'])].sort();
  if(types.some(t=>!['fact','finding','intent','goal','hint','digest'].includes(t)))throw new Error('未知上下文类型');
  const limit=Math.min(50,Math.max(1,args.limit??10));
  const sign=(kinds:string[])=>createHash('sha256').update(JSON.stringify([c.taskID,c.role,source.taskID,kinds,args.q??'',args.state??'',args.asset_id??0,args.intent_id??0,limit,...(assetIDs?[assetIDs]:[]),...(groups.length||args.observation_type?[groups,args.observation_type??'']:[])])).digest('hex');
  let signature=sign(types);
  let after=0,order:'asc'|'desc'='desc',upper=Number((await c.db.query('SELECT COALESCE(max(id),0) n FROM exploration_nodes WHERE exploration_id=$1',[source.expID])).rows[0]!.n);
  const window=args.cursor?readWindowCursor(args.cursor,signature):undefined;
  if(window){
    after=window.position;upper=window.upper;
  }else if(args.cursor){
    let parsed:{signature:string;after:number;upper:number;order?:'desc'};
    try{parsed=JSON.parse(Buffer.from(args.cursor,'base64url').toString('utf8'));}catch{throw new Error('无效上下文游标');}
    const legacyTypes=['fact','finding','intent','goal','hint','digest'].sort();
    if(!args.types&&!parsed.order&&parsed.signature===sign(legacyTypes)){types=legacyTypes;signature=parsed.signature;}
    if(parsed.signature!==signature||![parsed.after,parsed.upper].every(n=>Number.isSafeInteger(n)&&n>=0)||parsed.after>parsed.upper)throw new Error('游标不属于当前查询');
    // Pre-upgrade cursors keep their original direction until that snapshot ends.
    if(parsed.order!==undefined&&parsed.order!=='desc')throw new Error('无效上下文游标');
    after=parsed.after;upper=parsed.upper;order=parsed.order??'asc';
  }
  const result=await c.db.transaction(async db=>{
    // Index candidates and a bounded page do not benefit from JIT compilation.
    await db.query('SET LOCAL jit=off');
    return db.query(`WITH ${CONTEXT_SEARCH_MATCHES}, selected AS MATERIALIZED (
      SELECT n.id FROM exploration_nodes n
    WHERE n.exploration_id=$1 AND ${order==='desc'?'($2::bigint=0 OR n.id<$2)':'n.id>$2'} AND n.id<=$3 AND n.kind=ANY($4::text[])
      AND ($5='' OR n.id IN(SELECT node_id FROM search_matches))
      AND ($11::text IS NULL OR COALESCE(n.payload->>'observation_type','unknown')=$11)
      AND ($6='' OR (CASE WHEN n.kind='goal' THEN goal_display_state(n.id) ELSE n.state END)=$6)
      AND ($7::bigint[] IS NULL OR EXISTS(SELECT 1 FROM exploration_context_assets a WHERE a.node_id=n.id AND a.asset_id=ANY($7)))
      AND ($8::bigint=0 OR n.id=$8 OR EXISTS(SELECT 1 FROM exploration_edges e WHERE e.exploration_id=$1 AND e.src_id=$8 AND e.dst_id=n.id AND e.rel='yields'))
      AND EXISTS(SELECT 1 FROM tasks t WHERE t.exploration_id=$1 AND ${readableTaskSQL('t','$12','$13')})
      AND exploration_node_readable($1,n.id) ORDER BY n.id ${order==='desc'?'DESC':'ASC'} LIMIT $9
    ) SELECT n.id,n.kind,CASE WHEN n.kind='goal' THEN goal_display_state(n.id) ELSE n.state END state,left(COALESCE(n.payload->>'summary',n.payload->>'text',''),300) summary,n.content_version,n.owner,n.payload->>'observation_type' observation_type,n.payload->'writeback' writeback,
      n.payload->'scope' evidence_scope,
      hit.field,hit.snippet,hit.match_offset
    FROM selected chosen JOIN exploration_nodes n ON n.id=chosen.id
    LEFT JOIN LATERAL (
      SELECT d.field,substring(d.body FROM greatest(1,position(term.value in lower(d.body))-60) FOR 180) snippet,
        d.chunk_start+position(term.value in lower(d.body))-1 match_offset
      FROM context_search_documents d CROSS JOIN jsonb_array_elements($10::jsonb) g
      CROSS JOIN LATERAL jsonb_array_elements_text(g) term(value)
      WHERE d.node_id=n.id AND ${READABLE_DOCUMENT} AND d.field<>'/payload' AND d.grams @> context_search_grams(term.value)
       AND position(term.value in lower(d.body))>0
      ORDER BY CASE d.field WHEN '/payload/summary' THEN 0 WHEN '/payload/detail' THEN 1 ELSE 2 END,d.field,d.chunk_start LIMIT 1
    ) hit ON true
 ORDER BY n.id ${order==='desc'?'DESC':'ASC'}`,[source.expID,after,upper,types,groups.length?'indexed':'',args.state??'',assetIDs??null,args.intent_id??0,limit+1,JSON.stringify(groups),args.observation_type??null,c.taskID,c.expID]);
  });
  const bindings=await contextAssetBindings(c.db,source.expID,result.rows.slice(0,limit).map(n=>Number(n.id)));
  const items=boundedContextPage(result.rows.slice(0,limit).map(n=>({ref:`node:${n.id}`,node_id:Number(n.id),version:Number(n.content_version),kind:n.kind,state:n.state,summary:n.summary,...contextAssetSummary(bindings.get(Number(n.id))),owner:String(n.owner??'').slice(0,100),...(['fact','finding'].includes(String(n.kind))?{...evidenceScopePreview(n.evidence_scope,n.observation_type),writeback:n.writeback??{scope_status:'legacy_unspecified'}}:{}),
    ...(n.field?{field:n.field,snippet:n.snippet,match_offset:Number(n.match_offset),read:{ref:`node:${n.id}`,view:'detail',field:n.field,version:Number(n.content_version),offset:Math.max(0,Number(n.match_offset)-60)}}:{})})));
  const more=result.rows.length>items.length;
  return {source_task_id:source.taskID,inherited:source.taskID!==c.taskID,read_only:true,items,
    search_scope:{types,activity_included:false,match:args.match??'literal',topic:args.topic,observation_type:args.observation_type,scope:assetIDs?'current_assets':'task',...assetScopeSummary(assetIDs),focus_truncated:focus?.has_more??false,
      guidance:ASSET_CONTEXT_GUIDANCE,...(!items.length?{note:'当前查询未命中图谱节点；可指定 asset_id 或 scope="task" 补查，不能据此断言从未执行。'}:{})},
    has_more:more,order:order==='desc'?'newest_first':'oldest_first',
    next_cursor:more&&items.length?(order==='desc'?windowCursor(signature,upper,items.at(-1)!.node_id)
      :Buffer.from(JSON.stringify({signature,upper,after:items.at(-1)!.node_id})).toString('base64url')):null,
    detail_tool:'context_get',evidence_interpretation:EVIDENCE_INTERPRETATION};
}

export function contextSearchTool(c:ToolRunContext){return domainTool<Search>({name:'context_search',description:ASSET_CONTEXT_GUIDANCE+' 按索引文本、方向 topic、观察类型 observation_type、资产、意图和状态检索授权探索图；措辞不一致时用 topic 或 match=related 扩展已知别名，包含冷图原始节点。节点按新到旧返回；默认 fact/finding/intent。返回命中片段、Unicode match_offset 和可直接交给 context_get 的 read。has_more=true 时保留查询参数用 next_cursor 续页；第一页无结果不能证明方向未测试，优先按 asset_id 核对。来源任务只读。',readOnly:true,
  parameters:{type:'object',properties:{scope:{type:'string',enum:['current_assets','task'],description:'graph 默认按当前测试资产检索；task 显式扩展到所选任务全图（包括未绑定资产的记录）。指定 asset_id/intent_id/task_id 时按显式范围检索。'},...contextQueryProperties,source:{type:'string',enum:c.role==='planner'?['graph','planner_session','operations','needs']:['worker','mainagent'].includes(c.role)?['graph','operations','needs']:['graph','needs'],description:'默认 graph。needs/operations 支持 asset_id、scope、intent_id、task_id、limit、cursor；operations 查询本任务工具执行记录，Worker 仅能读取自己的记录；planner_session 召回规划历史'},...(c.role==='planner'?{include_content:{type:'boolean',description:'仅 planner_session：同时读取可完整容纳的短原文，最多3条、每条3000字符且总输出有界。original=true 且有 content/read_receipt 才是已返回原文；其他项按 read 用 context_get 续读。'},roles:{type:'array',minItems:1,maxItems:6,items:{type:'string',enum:PLANNER_HISTORY_ROLES},description:'仅 planner_session：按原始条目角色筛选。查规划结论可选 assistant；未指定保留所有角色。'}}:{}),q:{type:'string',maxLength:200,description:'不区分大小写的字面关键词；literal 按完整短语匹配；不同措辞可用 topic 或 match=related 补查。空值按筛选条件列出。'},types:{type:'array',items:{type:'string',enum:['fact','finding','intent','goal','hint','digest','activity']}},state:{type:'string'},asset_id:assetFilterProperties.asset_id,intent_id:{type:'integer',minimum:1},task_id:{type:'integer',minimum:1},limit:{type:'integer',minimum:1,maximum:50},cursor:{type:'string'}},
    allOf:[
      {not:{required:['source'],properties:{source:{enum:['operations','needs']}},anyOf:graphOnlySearchFields.map(key=>({required:[key]}))}},
      {not:{anyOf:[{required:['roles']},{required:['include_content']}],not:{required:['source'],properties:{source:{const:'planner_session'}}}}},
      {not:{required:['source'],properties:{source:{const:'planner_session'}},anyOf:historyExcludedFields.map(key=>({required:[key]}))}},
    ],
  },prepareArguments(input) {
    const args = input as Search;
    if (args && typeof args === 'object') validateSearchFilters(args);
    return args;
  },run:(args,ctx)=>searchContext(ctx,args)},c);}

function legacyContextGetTool(c:ToolRunContext){return domainTool<{ref:string;version?:number;offset?:number;after_edge?:number;anchor_offset?:number}>({name:'context_get',description:'读取 node:ID 的详情、证据和图关系。超过单页时继续 offset/after_edge/anchor_offset；version 可拒绝读取过程中被修改的节点。',readOnly:true,
  parameters:{type:'object',properties:{ref:{type:'string',pattern:'^node:[1-9][0-9]*$'},version:{type:'integer',minimum:0},offset:{type:'integer',minimum:0},after_edge:{type:'integer',minimum:0},anchor_offset:{type:'integer',minimum:0}},required:['ref']},
  async run(args,c){return c.db.transaction(async db=>{
    const ctx={...c,db};
    if(!/^node:[1-9][0-9]*$/.test(args.ref))throw new Error('无效节点引用');
    const id=Number(args.ref.slice(5));
    const draft=(await ownObservations(ctx,id))[0];
    if(draft){if(args.version!==undefined&&args.version!==Number(draft.draft_version))throw new Error('私有记录版本已变化，请重新读取');const body=JSON.stringify(draft.payload),offset=args.offset??0;return {ref:args.ref,version:Number(draft.draft_version),staged:true,published:false,node:{id,kind:draft.kind,payload:body.length<6000?draft.payload:undefined},payload_json:body.length<6000?undefined:body.slice(offset,offset+1000),next_offset:body.length<6000||offset+1000>=body.length?null:offset+1000};}
    await db.query('SELECT id FROM exploration_nodes WHERE id=$1 FOR SHARE',[id]);
    const resolved=await resolveGraphNode(ctx.db,ctx.taskID,ctx.expID,id);
    if(args.version!==undefined&&args.version!==resolved.node.content_version)throw new Error('节点版本已变化，请重新检索');
    const result=await nodeDetailTool(ctx).execute(ctx.toolCallID??'context-get',{node_id:id,offset:args.offset,after_edge:args.after_edge,anchor_offset:args.anchor_offset} as never,ctx.signal,undefined,{} as never);
    if(result.isError)throw new Error((result.content[0] as {text:string}).text);
    const detail=JSON.parse((result.content[0] as {text:string}).text);
    if(resolved.node.kind==='finding'){
      const finding=(await db.query('SELECT id,name,severity,summary,evidence,report,status,evidence_version,report_evidence_version FROM findings WHERE node_id=$1 AND task_id=$2',[id,resolved.taskID])).rows[0];
      const payload={...resolved.node.payload,finding_detail:finding??null},serialized=JSON.stringify(payload),offset=args.offset??0;
      const small=Buffer.byteLength(serialized)<8000;
      detail.node.payload=small?payload:undefined;
      detail.payload_json=small?undefined:serialized.slice(offset,offset+1000);
      detail.next_offset=small||offset+1000>=serialized.length?null:offset+1000;
    }
    return {...detail,ref:args.ref,version:resolved.node.content_version};
  });}},c);}


async function recallPermission(c:ToolRunContext,key:string){
  const row=(await c.db.query('SELECT enabled,agents FROM tools WHERE key=$1',[key])).rows[0];
  if(row&&(row.enabled===false||!Array.isArray(row.agents)||!row.agents.includes(c.role)))throw new Error(`当前角色无 ${key} 读取权限`);
}
async function searchActivitiesAndNodes(c:ToolRunContext,args:Search){
  await recallPermission(c,'search_worker_traces');
  // The old trace search is local-only. Merging tools must not add cross-task search.
  if(args.task_id&&args.task_id!==c.taskID)throw new Error('活动检索仅限本任务');
  const types=[...new Set(args.types??[])].sort(),limit=Math.min(50,Math.max(1,args.limit??10));
  if(types.some(t=>!['fact','finding','intent','goal','hint','digest','activity'].includes(t)))throw new Error('未知上下文类型');
  const assetIDs=await resolveAssetFilter(c,args,args.intent_id!==undefined);
  const signature=createHash('sha256').update(JSON.stringify([c.taskID,c.role,types,args.q??'',args.state??'',args.asset_id??0,args.intent_id??0,limit,...(assetIDs?[assetIDs]:[])])).digest('hex');
  let cursor:{signature:string;after:number;kind:string;nodes:number;activities:number;order?:'desc';time?:string}={signature,after:0,kind:'',nodes:0,activities:0,order:'desc'};
  if(args.cursor){
    try{cursor=JSON.parse(Buffer.from(args.cursor,'base64url').toString());}catch{throw new Error('无效上下文游标');}
    if(cursor.signature!==signature||![cursor.after,cursor.nodes,cursor.activities].every(n=>Number.isSafeInteger(n)&&n>=0)||!['','node','activity'].includes(cursor.kind))throw new Error('游标不属于当前查询');
    if(cursor.order!==undefined&&cursor.order!=='desc'||cursor.time!==undefined&&!Number.isFinite(Date.parse(cursor.time)))throw new Error('无效上下文游标');
  }else{
    const r=(await c.db.query('SELECT (SELECT COALESCE(max(id),0) FROM exploration_nodes WHERE exploration_id=$1) nodes,(SELECT COALESCE(max(id),0) FROM activity WHERE exploration_id=$1) activities',[c.expID])).rows[0]!;
    cursor.nodes=Number(r.nodes);cursor.activities=Number(r.activities);
  }
  const rows=(await c.db.query(`WITH candidates AS (
    SELECT n.id,'node'::text category,n.kind,CASE WHEN n.kind='goal' THEN goal_display_state(n.id) ELSE n.state END state,n.payload->>'summary' summary,(n.payload::text||COALESCE((SELECT f.evidence||f.report FROM findings f WHERE f.node_id=n.id AND f.task_id=$13 AND n.kind='finding'),'')) body,n.id node_id,n.content_version version,n.owner worker,false is_error,n.created_at
      FROM exploration_nodes n WHERE n.exploration_id=$1 AND n.id<=$2 AND n.kind=ANY($4::text[])
    UNION ALL
    SELECT a.id,'activity',a.kind,n.state,a.summary,COALESCE(a.detail,a.summary),a.node_id,n.content_version,a.worker,a.is_error,a.created_at
      FROM activity a JOIN exploration_nodes n ON n.id=a.node_id AND n.exploration_id=a.exploration_id
      WHERE a.exploration_id=$1 AND a.id<=$3 AND n.kind='intent' AND a.kind NOT IN ('usage','round','thinking')
  ) SELECT c.id,c.category,c.kind,c.state,left(c.summary,300) summary,c.node_id,c.version,left(c.worker,100) worker,c.is_error,c.created_at::text created_at FROM candidates c
    WHERE ${cursor.order==='desc'?'($12::timestamptz IS NULL OR (c.created_at,c.id,c.category)<($12::timestamptz,$5::bigint,$6::text))':'(c.id,c.category)>($5::bigint,$6::text) AND $12::timestamptz IS NULL'}
    AND ($7='' OR position(lower($7) in lower(COALESCE(c.body,'')||COALESCE(c.summary,'')))>0)
    AND ($8='' OR c.state=$8) AND ($9::bigint=0 OR c.node_id=$9 OR c.category='node' AND EXISTS(
      SELECT 1 FROM exploration_edges e WHERE e.exploration_id=$1 AND e.src_id=$9 AND e.dst_id=c.node_id AND e.rel='yields'))
    AND ($10::bigint[] IS NULL OR EXISTS(SELECT 1 FROM exploration_context_assets a WHERE a.node_id=c.node_id AND a.asset_id=ANY($10)))
    AND EXISTS(SELECT 1 FROM tasks t WHERE t.id=$13 AND t.exploration_id=$1 AND t.deleted_at IS NULL)
    AND exploration_node_readable($1,c.node_id) ORDER BY ${cursor.order==='desc'?'c.created_at DESC,c.id DESC,c.category DESC':'c.id,c.category'} LIMIT $11`,
    [c.expID,cursor.nodes,cursor.activities,types,cursor.after,cursor.kind,args.q??'',args.state??'',args.intent_id??0,assetIDs??null,limit+1,cursor.time??null,c.taskID])).rows;
  const page=boundedContextPage(rows.slice(0,limit)),last=page.at(-1);
  return {source_task_id:c.taskID,read_only:true,items:page.map(r=>({ref:`${r.category}:${r.id}`,kind:r.category==='activity'?'activity':r.kind,activity_kind:r.category==='activity'?r.kind:undefined,intent_id:r.category==='activity'?Number(r.node_id):undefined,state:r.state,version:Number(r.version),summary:Array.from(String(r.summary??'')).slice(0,300).join(''),is_error:r.is_error,worker:r.worker})),
    search_scope:{types,activity_included:true,...assetScopeSummary(assetIDs),...(!page.length?{note:'当前查询未命中已索引的图谱或活动；原生会话可能包含尚未投影到活动中的原始记录。'}:{})},
    has_more:rows.length>page.length,order:cursor.order==='desc'?'newest_first':'oldest_first',
    next_cursor:rows.length>page.length&&last?Buffer.from(JSON.stringify({...cursor,after:Number(last.id),kind:last.category,...(cursor.order==='desc'?{time:String(last.created_at)}:{})})).toString('base64url'):null};
}
const CONTEXT_VIEWS = ['summary', 'detail', 'output', 'parents', 'members'] as const;
type ContextView = typeof CONTEXT_VIEWS[number];
const REFERENCE_VIEWS = {
  activity: ['detail', 'output'],
  operation: ['summary', 'detail', 'output'],
  session: ['summary', 'detail', 'output'],
  output: ['detail'],
  attachment: ['detail'],
  traffic: ['detail'],
} as const satisfies Record<string, readonly ContextView[]>;
const nodeViews = (kind: string): readonly ContextView[] => CONTEXT_VIEWS.filter(view =>
  (view !== 'output' || kind === 'intent') && (view !== 'members' || kind === 'digest'));
const contextViewDescription = [
  '默认 detail。node: 的通用视图为 summary、detail、parents；intent 节点另外支持 output，digest 节点另外支持 members。',
  ...Object.entries(REFERENCE_VIEWS).map(([ref, views]) => `${ref}: 支持 ${views.join('、')}`),
].join('；');

interface RecallItem {asset_id?:number;ref:string;view?:ContextView;field?:string;offset?:number;version?:number;cursor?:string;max_chars?:number;}
interface RecallArgs {asset_id?:number;items?:RecallItem[];max_chars?:number;ref?:string;version?:number;offset?:number;after_edge?:number;anchor_offset?:number;}

function checkReadView(item: RecallItem, view: ContextView, supported: readonly ContextView[], version?: number) {
  if (supported.includes(view)) return;
  throw new ReadViewUnavailable(view, supported, {
    ref: item.ref, view: 'detail', offset: 0, ...readLimits(item), ...(version !== undefined ? { version } : {}),
  });
}
function pointer(value:unknown,field?:string):unknown{
  if(!field)return value;
  if(!field.startsWith('/'))throw new Error('field 必须是 JSON Pointer');
  for(const token of field.slice(1).split('/').map(s=>s.replace(/~1/g,'/').replace(/~0/g,'~'))){
    if(!value||typeof value!=='object'||!Object.hasOwn(value,token))throw new Error('field 不存在');
    value=(value as Record<string,unknown>)[token];
  }
  return value;
}
function readLimits(item:RecallItem){
  return {
    ...(item.max_chars!==undefined?{max_chars:item.max_chars}:{}),
    ...(item.asset_id!==undefined?{asset_id:item.asset_id}:{}),
  };
}

// Only a published node's root detail starts in a coordinate space independent
// of the previous version. Never substitute a new snapshot for a pinned page.
function isOlderRootRead(item:RecallItem,version:number){
  return item.version!==undefined && item.version<version && (item.view??'detail')==='detail'
    && (item.offset??0)===0 && !item.field && item.cursor===undefined;
}
function checkReadVersion(item:RecallItem,version:number|undefined,view:string){
  if(item.version===undefined||item.version===version)return;
  if(version===undefined){const {version:ignored,...retry}=item;throw new ReadSelectionRequired('此引用不使用图节点 version；移除此参数后读取。',[retry]);}
  // A new version is a new coordinate space. Never carry its old offset/cursor.
  // The old field may not exist in the new document (or may never have existed).
  // A root read is always valid; let that snapshot provide verified field choices.
  throw new ReadVersionChanged(item.version,version,{ref:item.ref,view,version,field:'',offset:0,...readLimits(item)});
}
export function contextGetTool(c:ToolRunContext){return domainTool<RecallArgs>({name:'context_get',readOnly:true,bindReferenceVersions:true,
  description:'按引用分页读取。detail=详情，output=输出，parents=上游，members=冷图成员。原样传 next_item 续读；仅在确需更长时指定 max_chars。field 选 JSON Pointer，省略或空串读整个视图，切换字段从 offset=0 开始。证据字段见 read_options。offset 单位以返回的 offset_unit 为准；来源任务只读。',
  parameters:{type:'object',additionalProperties:false,properties:{asset_id:assetFilterProperties.asset_id,items:{type:'array',minItems:1,maxItems:5,items:{type:'object',additionalProperties:false,properties:{asset_id:assetFilterProperties.asset_id,ref:{type:'string',pattern:'^((node|activity|operation):[1-9][0-9]*|session:[a-zA-Z0-9_-]+|(output|attachment|traffic):.+)$',description:'直接复制 ref。traffic:ID 仅列出选项，读取报文用 request_ref 或 response_ref。'},view:{type:'string',enum:CONTEXT_VIEWS,description:contextViewDescription},field:{type:'string',default:'',description:'JSON Pointer。node detail 中使用 /payload/contract、/payload/contract/work 或 /payload/evidence；不是 /contract。省略或空串读取整个视图，字段以 read_options 为准；原样使用 next_item。'},offset:{type:'integer',minimum:0},max_chars:{type:'integer',minimum:1,maximum:24000,description:'本条正文字符上限，适用于所有引用；不改变 offset_unit，受批量总预算限制。'},version:{type:'integer',minimum:0,description:'首次省略。0 是实际版本，不能跨节点复用。续页按 next_item 锁定版本。节点详情首页版本过旧时另附 current_page，其他版本冲突按 read_options 重读。'},cursor:{type:'string',description:'关系页游标，沿用 next_item。'}},required:['ref']}},max_chars:{type:'integer',minimum:256,maximum:24000,description:'批量总字符上限。'}},required:['items']},
  async run(args,ctx){
    if(!args.items&&args.ref){const result=await legacyContextGetTool(ctx).execute(ctx.toolCallID??'legacy-read',args as never,ctx.signal,undefined,{} as never);if(result.isError)throw new Error((result.content[0] as {text:string}).text);return JSON.parse((result.content[0] as {text:string}).text);}
    if(!args.items?.length||args.items.length>5)throw new Error('items 需要 1–5 个引用');
    const economical=ctx.role==='planner'||ctx.role==='worker';
    const explicitItemBudget=args.items.some(item=>item.max_chars!==undefined);
    let budget=Math.min(24000,Math.max(256,args.max_chars??(economical&&!explicitItemBudget?2400:8000))),bytes=18000;
    const items=[];
    for(let i=0;i<args.items.length;i++){
      const item={...args.items[i]!,asset_id:args.items[i]!.asset_id??args.asset_id},view=item.view??'detail';
      try{
        await recallPermission(ctx,'context_get');
        if(item.max_chars!==undefined){
          if(!Number.isSafeInteger(item.max_chars)||item.max_chars<1||item.max_chars>24000)throw new Error('items.max_chars 必须是 1–24000 的整数');
        }
        const remaining=args.items.length-i;
        const take=Math.max(1,Math.min(item.max_chars??24000,Math.floor(budget/remaining),Math.floor(bytes/remaining/6)));
        const nativeReference = /^(output|attachment|traffic):/.exec(item.ref);
        if (nativeReference) checkReadView(item,view,REFERENCE_VIEWS[nativeReference[1] as 'output'|'attachment'|'traffic']);
        const evidence=await contextEvidence(ctx,item,take);
        if(evidence){
          items.push(evidence);
          bytes-=Buffer.byteLength(JSON.stringify(evidence));
          if('content' in evidence)budget-=unicodeLength(evidence.content);
          continue;
        }
        if((view==='parents'||view==='members')&&(item.offset??0)>0&&!item.cursor)
          throw new Error('关系分页请从 offset 0 重新读取，再沿用 page_cursor 和 next_offset 续读');
        const match=/^(node|activity|operation|session):([a-zA-Z0-9_-]+)$/.exec(item.ref);if(!match)throw new Error('无效引用');
        const id=Number(match[2]);let evidenceScope:unknown;let data:unknown,version:number|undefined,sourceTask=ctx.taskID,nextCursor:string|null=null,pageCursor:string|undefined,dispatchPage=false;
        const offset=Math.max(0,item.offset??0);
        let publishedDetail=false;
        let sliced:{content:string;total:number;source_hash:string}|undefined;
        if(match[1]==='session'){
          if(item.asset_id!==undefined)throw new Error('原始会话条目没有可靠资产归属；请按 node 引用查询或移除 asset_id 读取指定历史条目');
          if(item.version!==undefined){const {version:ignored,...retry}=item;throw new ReadSelectionRequired('session: 引用指向不可变历史条目，不使用图节点 version；移除此参数后读取同一条原文。',[retry]);}
          checkReadView(item,view,REFERENCE_VIEWS.session);
          const page=view==='output'?await getPlannerDispatchOutput(ctx,item.ref,item.cursor):undefined;
          if(page){
            if(offset>0&&!item.cursor)throw new Error('派单回执分段续读必须携带 page_cursor');
            data=page.data;nextCursor=page.next_cursor;pageCursor=page.page_cursor;dispatchPage=true;
          }else{
            if(item.cursor)throw new Error('历史会话不支持关系游标');
            if(item.field==='/content')sliced=await getPlannerHistoryContent(ctx,item.ref,offset,take);
            if(!sliced)data=await getPlannerHistory(ctx,item.ref);
          }
        }else if(!Number.isSafeInteger(id)||id<=0){throw new Error('无效节点或活动引用');
        }else if(match[1]==='operation'){
          const page=await readOperations(ctx,{id,asset_id:item.asset_id});
          if(!page.items[0])throw new Error('当前任务或意图没有该操作记录');
          checkReadView(item,view,REFERENCE_VIEWS.operation);
          data=page.items[0];
          if(view==='summary'){const {result,...meta}=data as Record<string,unknown>;data=meta;}
        }else if(match[1]==='activity'){
          await recallPermission(ctx,'get_worker_trace');
          const a=(await ctx.db.query(`SELECT a.* FROM activity a
            JOIN exploration_nodes n ON n.id=a.node_id AND n.exploration_id=a.exploration_id AND n.kind='intent'
            JOIN tasks t ON t.exploration_id=a.exploration_id
            WHERE a.id=$1 AND a.kind NOT IN ('thinking','usage','round') AND ${readableTaskSQL('t','$2','$3')}`,[id,ctx.taskID,ctx.expID])).rows[0];
          if(!a)throw new Error('活动不存在');
          const resolved=await resolveGraphNode(ctx.db,ctx.taskID,ctx.expID,Number(a.node_id));
          if(resolved.node.kind!=='intent')throw new Error('仅支持 Worker 活动');
          await assertNodeAsset(ctx,Number(a.node_id),item.asset_id);
          sourceTask=resolved.taskID;version=resolved.node.content_version;
          checkReadView(item,view,REFERENCE_VIEWS.activity,version);
          data={ref:item.ref,intent_id:Number(a.node_id),kind:a.kind,is_error:a.is_error,summary:a.summary,detail:a.detail,output_type:a.is_error?'error':(a.metadata as Record<string,unknown>|undefined)?.event_type==='outcome'?'final':'progress'};
        }else{
          const draft=(await ownObservations(ctx,id))[0];
          if(draft){
            if(item.asset_id!==undefined)throw new Error('私有草稿尚无已发布资产关联，请移除 asset_id 按引用读取');
            version=Number(draft.draft_version);
            checkReadView(item,view,['summary','detail'],version);
            data={staged:true,published:false,payload:draft.payload};
          }
          else{
            const meta=await contextNode(ctx,id);
            if(['fact','finding'].includes(meta.kind))evidenceScope={...evidenceScopePreview(meta.scope,meta.observation_type),
              claim:meta.observation_type==='negative'?'reported_negative':'reported',scope_verified:false,unmeasured_directions:'unknown',direction_exclusions:[]};
            if(view!=='parents'&&view!=='members')await assertNodeAsset(ctx,id,item.asset_id);
            sourceTask=meta.taskID;version=meta.version;
            checkReadView(item,view,nodeViews(meta.kind),version);
            publishedDetail=view==='detail';
            if(!isOlderRootRead(item,version))checkReadVersion(item,version,view);
            if(view==='summary'){
              data={ref:item.ref,kind:meta.kind,state:meta.state,summary:meta.summary,version,...(['fact','finding'].includes(meta.kind)?{...evidenceScopePreview(meta.scope,meta.observation_type),evidence_interpretation:EVIDENCE_INTERPRETATION}:{})};
            }else if(view==='parents'||view==='members'){
              await recallPermission(ctx,view==='members'?'expand_digest':'node_detail');
              const page=await contextRelations(ctx,meta,view,item.cursor,item.asset_id);data=page.items;nextCursor=page.next_cursor;pageCursor=page.page_cursor;
            }else {
            if(view==='detail'&&item.field){
              const field=await contextNodeString(ctx,meta,item.field,offset,take);
              if(field)sliced=field;
            }
            if(!sliced){
            const r=await resolveGraphNode(ctx.db,ctx.taskID,ctx.expID,id);
            version=r.node.content_version;
            if(['fact','finding'].includes(r.node.kind))evidenceScope={...evidenceScopePreview(r.node.payload.scope,r.node.payload.observation_type),
              claim:r.node.payload.observation_type==='negative'?'reported_negative':'reported',scope_verified:false,unmeasured_directions:'unknown',direction_exclusions:[]};
            if(view==='output'){
              await recallPermission(ctx,'get_worker_trace');
              if(r.node.kind!=='intent')throw new Error('output 仅支持意图');
              data={execution_stop:r.node.payload.execution_stop,execution_result:r.node.payload.execution_result,
                activity:(await ctx.db.query("SELECT id,kind,summary,detail,is_error,metadata FROM activity WHERE exploration_id=$1 AND node_id=$2 AND kind='result' AND (metadata->>'event_type'='outcome' OR metadata->>'event_type' IS NULL) ORDER BY id DESC LIMIT 1",[r.expID,id])).rows[0]??null};
            }else if(view==='detail'){
              data={...r.node,anchors:await ctx.db.exploration(r.expID).anchorAssetIDs(id),...(r.node.kind==='finding'?{finding_detail:(await ctx.db.query('SELECT id,name,severity,summary,evidence,report,status,evidence_version,report_evidence_version FROM findings WHERE node_id=$1 AND task_id=$2',[id,r.taskID])).rows[0]??null}:{})};
            }else throw new Error('未知视图');
            }
            }
          }
        }
        // resolveGraphNode can observe a newer version than the metadata query.
        // Decide from the actual page, never the earlier metadata or requested pin.
        const changed=publishedDetail && version!==undefined && isOlderRootRead(item,version);
        if(!changed)checkReadVersion(item,version,view);
        let value:unknown;
        if(!sliced){
          try{value=pointer(data,item.field);}catch(error){
            if(error instanceof Error&&error.message==='field 不存在'){
              const options=fieldReadOptions(data,{ref:item.ref,view,version,...readLimits(item)});
              // Overview projections flatten payload fields; do not interpret
              // their paths as raw-node paths or silently change a read receipt.
              const nested='/payload'+item.field;
              if(view==='detail'&&item.field?.startsWith('/')&&!item.field.startsWith('/payload/')){
                try{pointer(data,nested);options.unshift({ref:item.ref,view,version,field:nested,offset:0,...readLimits(item)});}catch{/* No invented aliases. */}
              }
              throw new ReadSelectionRequired('field 不存在；节点 detail 的业务字段位于 /payload 下，摘要结构不能直接作为字段路径。使用 read_options 从 offset=0 读取。',options);
            }
            throw error;
          }
        }
        const text=sliced?'':typeof value==='string'?value:JSON.stringify(value??null);
        const total=sliced?.total??unicodeLength(text);
        // pointer(data, undefined) and pointer(data, '') select the same root on every page.
        // Keep the returned coordinate explicit; never infer a nested field from an offset.
        const content=sliced?.content??unicodeSlice(text,offset,offset+take),returnedChars=unicodeLength(content);budget-=returnedChars;bytes-=Buffer.byteLength(JSON.stringify(content));
        const nextOffset=offset+take<total?offset+take:null;
        const coordinate:ReadCoordinate={ref:item.ref,view,field:item.field??'',...(version!==undefined?{version}:{}),...(pageCursor?{cursor:pageCursor}:{}),unit:'unicode_codepoints',format:sliced||typeof value==='string'?'text':'json'};
        const pageLimit=readLimits(item);
        const nextItem=nextOffset!==null?{ref:item.ref,view,field:coordinate.field,version,offset:nextOffset,...pageLimit,...(pageCursor?{cursor:pageCursor}:{})}
          :nextCursor?{ref:item.ref,view,field:coordinate.field,version,offset:0,cursor:nextCursor,...pageLimit}:undefined;
        const readReceipt={version:1,coordinate,source_hash:sliced?.source_hash??createHash('sha256').update(text).digest('hex'),start:Math.min(offset,total),end:Math.min(offset,total)+returnedChars,total};
        const historySegment=match[1]==='session'?{segment:{start:offset,end:offset+returnedChars,total,complete:offset===0&&nextOffset===null},
          ...(offset>0||nextOffset!==null?{note:'仅当前分段；未返回区间不能视为已读或无证据。'}:{})}:{};
        const page={ref:item.ref,view,field:coordinate.field,version,source_task_id:sourceTask,inherited:sourceTask!==ctx.taskID,content,total_chars:total,offset_unit:coordinate.unit,next_offset:nextOffset,read_receipt:readReceipt,...(evidenceScope?{evidence_scope:evidenceScope}:{}),...historySegment,...(nextItem?{next_item:nextItem}:{}),...(coordinate.field===''&&nextOffset!==null&&!['parents','members'].includes(view)&&!dispatchPage?{note:'当前仅返回整个视图 JSON 的一页；按 next_item 续读。若改读证据字段，使用 read_options 从该字段 offset=0 开始，不能复用 JSON 偏移。',read_options:fieldReadOptions(data,{ref:item.ref,view,version,...pageLimit})}:{}),...(view==='parents'||view==='members'||dispatchPage?{page_cursor:pageCursor,next_cursor:nextOffset!==null?null:nextCursor}:{} )};
        items.push(changed ? {
          ref:item.ref,view,status:'version_changed',requested_version:item.version,current_version:version,
          note:'指定的旧版本未读取。current_page 是当前版本首页，只能按其中的 next_item 续读，不能拼接旧版本。',
          current_page:page,
        } : page);
      }catch(error){items.push({ref:item.ref,view,index:i,error:error instanceof Error?error.message:String(error),...(error instanceof ReadSelectionRequired?{error_code:error.code,read_options:error.read_options}: {}),...(error instanceof ReadViewUnavailable?{supported_views:error.supported_views}:{}),...(error instanceof ReadVersionChanged?{current_version:error.current_version}:{})});}
    }
    const failed=items.filter(item=>'error' in item).length;
    if(failed)throw new ToolResultError(failed===items.length
      ? '没有读到任何请求项；请核对各项的 error 和 read_options。'
      : `已读取 ${items.length-failed}/${items.length} 项；请核对失败项及 read_options。`,
      {error_code:failed===items.length?'CONTEXT_READ_FAILED':'CONTEXT_READ_PARTIAL', succeeded:items.length-failed, failed, items});
    return {items};
  }},c);}

export async function workerLaunchContext(c:ToolRunContext,intentID:number){
  const rows=await c.db.query(`SELECT src_id FROM exploration_edges WHERE exploration_id=$1 AND dst_id=$2 AND rel='derived_from' ORDER BY id LIMIT 21`,[c.expID,intentID]);
  const parents=await authorizedNodes(c.db,c.taskID,c.expID,await c.db.exploration(c.expID).nodesByIDs(rows.rows.slice(0,20).map(r=>Number(r.src_id))));
  const node=await c.db.exploration(c.expID).getNode(intentID);
  const retryID=Number(node?.payload.retry_of);
  const previous=Number.isSafeInteger(retryID)&&retryID>0&&retryID!==intentID
    ?await c.db.exploration(c.expID).getNode(retryID):null;
  const previousAttempt=retryAttemptSummary(intentID,previous);
  const inherited=[];
  const basis=(node?.payload.contract as {basis?:{node_id:number}[]}|undefined)?.basis??[];
  for(const ref of basis){
    if(parents.some(n=>n.id===ref.node_id))continue;
    try{const source=await resolveGraphNode(c.db,c.taskID,c.expID,ref.node_id);inherited.push({ref:`node:${source.node.id}`,version:source.node.content_version,summary:String(source.node.payload.summary??'').slice(0,600),source_task_id:source.taskID});}catch{/* Revoked references are never injected. */}
  }
  const drafts=await ownObservations({...c,intentID});
  const assetEvidence=await searchContext({...c,intentID},{types:['fact','finding'],limit:10});
  // Initial coordination hints only, not other Workers' transcripts or tool calls.
  const peers=(await c.db.query(`SELECT n.id,n.content_version,n.state,n.owner,left(n.payload->>'summary',300) summary,
    left(n.payload->'contract'->>'objective',500) objective
    FROM exploration_nodes n WHERE n.exploration_id=$1 AND n.kind='intent' AND n.id<>$2
      AND n.state IN ('open','running','paused') AND exploration_node_readable($1,n.id)
      AND EXISTS(SELECT 1 FROM exploration_edges mine JOIN exploration_edges peer ON peer.src_id=mine.src_id
        JOIN exploration_nodes basis ON basis.id=mine.src_id AND basis.state<>'origin'
        WHERE mine.exploration_id=$1 AND peer.exploration_id=$1 AND mine.dst_id=$2 AND peer.dst_id=n.id
          AND mine.rel='derived_from' AND peer.rel='derived_from')
    ORDER BY n.id DESC LIMIT 6`,[c.expID,intentID])).rows;
  return {intent_id:intentID,asset_evidence:assetEvidence,asset_context_guidance:ASSET_CONTEXT_GUIDANCE,private_observations:drafts.map(d=>({ref:`node:${d.node_id}`,kind:d.kind,summary:String((d.payload as Record<string,unknown>).summary??'').slice(0,300),staged:true,version:Number(d.draft_version)})),upstream:[...parents.map(n=>({ref:`node:${n.id}`,version:n.content_version,summary:String(n.payload.summary??'').slice(0,600)})),...inherited],more_parents:rows.rows.length>20,
    related_directions:peers.map(p=>({ref:`node:${p.id}`,version:Number(p.content_version),state:p.state,owner:p.owner,summary:p.summary,objective:p.objective})),
    progress:progressSummary((await c.db.query('SELECT progress FROM worker_checkpoints WHERE intent_id=$1',[intentID])).rows[0]?.progress??node?.payload.progress),previous_result:resultSummary(node?.payload.previous_result),execution_stop:stopSummary(node?.payload.execution_stop),
    ...(previousAttempt?{previous_attempt:previousAttempt}:{}),
    own_findings:await searchContext(c,{intent_id:intentID,types:['fact','finding'],limit:10}),
    graph_access:{search:'context_search',detail:'context_get',note:'只执行当前意图；执行中及时用 record_fact 保存已形成的结论并合并相关观察，已验证漏洞及时用 report_finding，最后简洁总结。意图外的新增线索保留依据与未验证部分交回 Planner，不接续执行。private_observations 和 progress 是旧版历史材料，须复核后重新写回，不自动发布。'}};
}
