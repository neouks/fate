import {isIP} from 'node:net';
import {RECORD_FACT_GUIDANCE} from './input-contracts.js';
import {normalizeToolArguments} from './arguments.js';
import {factScopeSchema,validateFactIntegrity,evidenceScopePreview,EVIDENCE_INTERPRETATION} from '../evidence/fact-integrity.js';
import {contextBindingReceipt} from '../db/asset-context.js';
import {followUpSchema,normalizeFollowUp,type FollowUp} from '../agent/direction-review.js';
import {writeOrigin,writeAnchors,assertDirectWrite,sourceFields,sameSource} from './write-origin.js';
import {assertOriginalEvidence} from '../evidence/history-placeholder.js';
import { GraphWriteDenied, resolveGraphNode, authorizedNodes } from "../db/graph_view.js";
// 探索图读写工具：record_fact（写通道纪律核心）、node_detail、
// search_worker_traces / get_worker_trace（worker 间过程级信息交换）。

import { domainTool } from "./define.js";
import {batchWriteError} from "./errors.js";
import type { ToolRunContext } from "./context.js";
import { KindFact, RelYields } from "../db/exploration.js";
import {writebackReceipt,savedWritebackReceipt,type WritebackScope} from './writeback-scope.js';

// ─── record_fact：worker 写回事实（intent --yields--> fact）─────────────────

interface FactInput { follow_up?:FollowUp; summary: string; important_reason?: string; evidence?: string; detail?:string; scope?:WritebackScope; observation_type?:'observed'|'inferred'|'negative'|'unknown';confidence?: "low" | "medium" | "high"; asset_ids?: number[]; protection?:{kind:'waf'|'source_ip_block';detected:boolean;source_ip?:string}; }

interface RecordFactArgs extends Partial<FactInput> { facts?: FactInput[]; }

export function recordFactTool(ctx: ToolRunContext) {
  const singleProperties = {
    summary: {type:'string', pattern:'\\S', description:ctx.role==='worker'?'一句话概括当前意图的结论。若实际观察到值得 Planner 跟进的范围外线索，在同一 summary 末尾加“另有待规划线索（未验证）”及线索对象，便于 Planner 从索引发现；没有线索不添加。':'一句话概括相关观察形成的综合结论'},
    important_reason: {type:'string',minLength:1,maxLength:500,pattern:'\\S',description:'可选：仅对影响目标判断、关键阻碍或后续决策的重要事实说明原因；用于系统审计，不改变执行和调度。普通请求观察不标记。'},
    evidence: {type:'string', pattern:'\\S', description:ctx.role==='worker'?'Worker 必填：支撑结论的证据原文':'支撑结论的证据原文'},
    detail: {type:'string', description:'汇总支撑结论的相关观察、验证方法、细节和限制，标明各观察的条件及不确定性'+(ctx.role==='worker'?'。有待规划线索时注明实际观察、原文来源、未验证部分和后续问题；线索不是本意图的新验收项，不自行验证。':'')},
    scope: factScopeSchema,
    follow_up:{...followUpSchema,description:"可选的重要待规划线索。保留实际正向观察和未解问题，必须以本条 evidence 支撑；没有新增线索不填。"},
    observation_type: {type:'string', enum:['observed','inferred','negative','unknown'], description:'区分实测、推断、负面或未知'},
    confidence: {type:'string', enum:['low','medium','high'], description:'默认 medium'},
    asset_ids: {type:'array', items:{type:'integer',minimum:1}, description:'填写本结论实际涉及的资产 ID，供按资产检索与证据归属；新资产先 insert_assets 登记。缺省仅按来源意图提供上下文检索关联，不视为实际受影响资产'},
    protection:{type:'object',additionalProperties:false,properties:{
      kind:{type:'string',enum:['waf','source_ip_block']},detected:{type:'boolean'},source_ip:{type:'string'},
    },required:['kind','detected'],description:'可选：已实测的防护状态；必须同时提供真实 evidence、asset_ids 和 observed/negative 类型。来源 IP 封禁需填写 source_ip。'},
  };
  const required = ['summary', 'evidence', 'scope', 'observation_type'];
  return domainTool<RecordFactArgs>(
    {
      name: "record_fact",
      description: "执行中及时保存已形成的新结论，成功立即入图，不等意图结束。相关观察合并，细节放 detail，实测防护状态用 protection 连同 asset_ids 写入画像。"+RECORD_FACT_GUIDANCE,
      promptSnippet: "及时写回已形成的结论，合并相关观察，附真实证据",
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          facts: {
            type: 'array', minItems: 1, maxItems: 20,
            items: {type:'object', properties:singleProperties, required, additionalProperties:false},
            description: '必填；单条结论也放入数组，多条仅用于彼此独立、无法归并的结论。每项独立保存，部分成功只重试失败项',
          },
        },
        required: ['facts'],
      },
      prepareArguments(input) {
        // Older native sessions can still emit the single-item shape. Wrap only
        // its structure; never infer a summary, evidence, or unknown fields.
        if(!input||typeof input!=='object'||Array.isArray(input))return input as RecordFactArgs;
        const value=input as Record<string,unknown>;
        const normalized=Object.hasOwn(value,'facts')?value as RecordFactArgs:
          {facts:[normalizeToolArguments(value,{type:'object',properties:singleProperties}) as FactInput]};
        if(Array.isArray(normalized.facts))for(const [index,fact] of normalized.facts.entries()){
          if(!fact||typeof fact!=='object'||Array.isArray(fact))continue;
          const missing=required.filter(key=>!Object.hasOwn(fact,key));
          if(missing.length)throw new Error(`RECORD_FACT_REQUIRED: facts[${index}] 缺少必填 ${missing.join('、')}；保留已有内容并补齐真实结论或证据后提交。detail 不能代替 summary。本次未执行，未保存任何事实。`);
        }
        return normalized;
      },
      transactional:false,
      async run(args, ctx) {
        assertDirectWrite(args);
        const save=async(args:Partial<FactInput>,ctx:ToolRunContext,legacyCallID?:string)=>{const result=await ctx.db.transaction(async db=>{
        await ctx.hooks.assertOwnership?.(db);
        assertDirectWrite(args);
        if(args.important_reason!==undefined&&(typeof args.important_reason!=='string'||!args.important_reason.trim()||Array.from(args.important_reason).length>500))throw new Error('important_reason 需要 1–500 字符');
        if (!args.summary?.trim()) throw new Error('summary 不能为空');
        if (ctx.role === 'worker' && !args.evidence?.trim()) throw new Error('事实缺少实际证据');
        const c={...ctx,db};
        const s = c.db.exploration(c.expID);
        const origin = await writeOrigin(c);
        const anchors = await writeAnchors(c,origin,args.asset_ids);
        if(args.protection){
          if(!args.evidence?.trim()||!anchors.length||args.observation_type!==(args.protection.detected?'observed':'negative'))
            throw new Error('防护观察需要真实 evidence、当前资产 ID；已检出使用 observed，未检出使用 negative');
          if(args.protection.kind==='source_ip_block'&&!isIP(args.protection.source_ip??''))
            throw new Error('来源 IP 封禁观察需要有效 source_ip');
          if(args.protection.kind==='waf'&&args.protection.source_ip!==undefined)
            throw new Error('WAF 观察不需要 source_ip');
        }
        if (c.toolCallID) {
          const old=(await db.query("SELECT id,payload,content_version FROM exploration_nodes WHERE exploration_id=$1 AND kind='fact' AND tool_call_id=ANY($2::text[]) ORDER BY id LIMIT 1",[c.expID,[c.toolCallID,...(legacyCallID?[legacyCallID]:[]) ]])).rows[0];
          if (old) {
            const payload=old.payload as Record<string,unknown>;
            if (!sameSource(c,origin,payload)) throw new Error('工具调用编号已用于其他来源');
            const savedAnchors=await s.anchorAssetIDs(Number(old.id));
            await writeAnchors(c,origin,savedAnchors);
            return {fact_id:Number(old.id),ref:`node:${old.id}`,version:Number(old.content_version),anchored_assets:savedAnchors.length,asset_ids:savedAnchors,writeback:savedWritebackReceipt(payload.writeback)};
          }
        }
        assertOriginalEvidence(args);
        const integrity=validateFactIntegrity(args);
        const payload: Record<string, unknown> = {
          summary: args.summary,
          ...sourceFields(c,origin),
        };
        if(args.important_reason)payload.important_reason=args.important_reason.trim();
        if (args.evidence) payload["evidence"] = args.evidence;
        if(args.detail)payload.detail=args.detail;
        const followUp=normalizeFollowUp(args.follow_up);
        if(followUp){if(!args.evidence?.trim())throw new Error("待规划线索需要实际证据");payload.follow_up=followUp;}
        payload.observation_type=integrity.observation_type;
        payload.semantic_verified=false;
        if(args.protection)payload.protection=args.protection;
        payload["confidence"] = args.confidence ?? "medium";
        const scope=integrity.scope;
        payload.scope=scope;
        payload.writeback=writebackReceipt(anchors,scope,args.evidence,String(payload.observation_type));

        const factID = await s.addNode(KindFact, payload, 0, "confirmed", c.workerName ?? c.role, anchors);
        const saved=await db.query('UPDATE exploration_nodes SET tool_call_id=$2 WHERE id=$1 RETURNING content_version',[factID,c.toolCallID??null]);
        await s.link(origin.id, RelYields, factID);
        if(args.important_reason)await s.appendActivity({node_id:factID,worker:'system',kind:'status',summary:args.summary,detail:args.important_reason.trim(),
          metadata:{event_type:'important_fact',source:c.role,important_fact:{fact_id:factID,...(origin.kind==='intent'?{intent_id:origin.id}:{}),reason:args.important_reason.trim()}}});
        ctx.signal?.throwIfAborted();
        return { fact_id: factID,ref:`node:${factID}`,version:Number(saved.rows[0]!.content_version), anchored_assets: anchors.length,asset_ids:anchors,writeback:payload.writeback };
      });return {...result,...await contextBindingReceipt(ctx.db,ctx.expID,result.fact_id)};};
        if(args.facts===undefined)return save(args,ctx);
        if(!Array.isArray(args.facts)||!args.facts.length||args.facts.length>20||Object.keys(args).some(key=>key!=='facts'))throw new Error('使用 summary 单条或 facts 批量输入，不能混用');
        const results=[];
        for(let i=0;i<args.facts.length;i++){
          ctx.signal?.throwIfAborted();
          try{results.push(await save(args.facts[i]!,{...ctx,toolCallID:ctx.toolCallID?`${ctx.toolCallID}:item:${i}`:undefined},args.facts.length===1?ctx.toolCallID:undefined));}
          catch(error){results.push({fact_id:0,error:error instanceof Error?error.message:String(error),
            ...(error instanceof GraphWriteDenied?{error_code:'GRAPH_WRITE_DENIED'}:{})});}
        }
        const receipt={fact_ids:results.map(r=>r.fact_id),results};
        if(results.every(r=>!r.fact_id))throw batchWriteError('本批事实均未写回',receipt,results.filter(r=>'error' in r));
        return receipt;
      },
    },
    ctx,
  );
}

// ─── node_detail：任意节点钻取 ───────────────────────────────────────────────

interface NodeDetailArgs { node_id: number; offset?: number; after_edge?: number; anchor_offset?: number; }

export function nodeDetailTool(ctx: ToolRunContext) {
  return domainTool<NodeDetailArgs>(
    {
      name: "node_detail",
      description: "查看探索图中一个节点的完整详情：payload、状态、上下游边（血缘）、锚定资产。",
      promptSnippet: "钻取节点详情与血缘",
      parameters: {
        type: "object",
        properties: { node_id: { type: "integer", description: "节点 id" }, offset:{type:"integer",minimum:0},after_edge:{type:"integer",minimum:0},anchor_offset:{type:"integer",minimum:0} },
        required: ["node_id"],
      },
      readOnly: true,
      async run(args, c) {
        const resolved = await resolveGraphNode(c.db, c.taskID, c.expID, args.node_id);
        const { node } = resolved;
        const s = c.db.exploration(resolved.expID);
        const edges = await c.db.query(
          `SELECT id, src_id, rel, dst_id FROM exploration_edges
           WHERE exploration_id=$1 AND (src_id=$2 OR dst_id=$2) AND id>$3 ORDER BY id LIMIT 11`,
          [resolved.expID, args.node_id,args.after_edge??0],
        );
        const anchors = await s.anchorAssetIDs(args.node_id);
        const anchorAssets =
          anchors.length > 0
            ? (await c.db.assets().getByIDs(anchors.slice(args.anchor_offset??0,(args.anchor_offset??0)+10),c.taskID)).map((a) => ({
                id: a.id,
                type: a.type,
                host: a.domain || a.ip || a.url || a.app_name || a.bundle_id,
              }))
            : [];
        const visibleEdges=[];
        for(const edge of edges.rows.slice(0,10)){
          const otherID=Number(edge.src_id)===node.id?Number(edge.dst_id):Number(edge.src_id);
          const other=await s.getNode(otherID);
          if(other&&(await authorizedNodes(c.db,resolved.taskID,resolved.expID,[other])).length)visibleEdges.push(edge);
        }
        const payload=JSON.stringify(node.payload),offset=Math.max(0,args.offset??0),full=Buffer.byteLength(payload)<8000;
        return {
          source_task_id: resolved.taskID, inherited: resolved.inherited,
          node: { id: node.id, kind: node.kind, state: node.state, version:node.content_version,payload: full?node.payload:undefined, created_at: node.created_at,
            ...(['fact','finding'].includes(node.kind)?{...evidenceScopePreview(node.payload.scope,node.payload.observation_type),evidence_interpretation:EVIDENCE_INTERPRETATION}:{}) },
          payload_json: full?undefined:payload.slice(offset,offset+1000),
          next_offset: full||offset+1000>=payload.length?null:offset+1000,
          edges: visibleEdges,
          next_edge:edges.rows.length>10?Number(edges.rows[9]!.id):null,
          next_anchor_offset:(args.anchor_offset??0)+10<anchors.length?(args.anchor_offset??0)+10:null,
          anchors: anchorAssets,
        };
      },
    },
    ctx,
  );
}

// ─── search_worker_traces：跨 work 过程检索 ────────────────────────────────

interface SearchTracesArgs { query: string; limit?: number; before_id?: number; }

export function searchWorkerTracesTool(ctx: ToolRunContext) {
  return domainTool<SearchTracesArgs>(
    {
      name: "search_worker_traces",
      description:
        "在本任务其他 work 的执行过程（activity 轨迹）里按关键字检索——很多有价值的观察（报错、响应片段、隐藏参数）" +
        "不会升格为正式 fact，但留在过程里。命中项带 intent_id/step_id，可用 get_worker_trace 取完整内容。" +
        "自动排除你自己这条意图的步骤。",
      promptSnippet: "检索其他 work 的执行过程观察",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "关键字（不区分大小写）" },
          before_id:{type:"integer",minimum:0,description:"将返回的 next_cursor 填入此参数续页，其他筛选不变"},
          limit: { type: "integer", minimum:1, maximum:20, description: "默认 10，上限 20" },
        },
        required: ["query"],
      },
      readOnly: true,
      async run(args, c) {
        const limit = Math.min(Math.max(args.limit ?? 10, 1), 20);
        const q = `%${args.query.replace(/[%_\\]/g, (m) => "\\" + m)}%`;
        const res = await c.db.query(
          `SELECT id, node_id, worker, kind, tool, summary,
                  substring(COALESCE(detail, summary) FROM greatest(1, strpos(lower(COALESCE(detail, summary)), lower($6)) - 60) FOR 240) AS context
           FROM activity
           WHERE exploration_id=$1 AND node_id IS NOT NULL AND node_id IS DISTINCT FROM $3
             AND kind NOT IN ('usage','round','thinking')
             AND (summary ILIKE $2 OR detail ILIKE $2) AND ($5::bigint=0 OR id<$5)
           ORDER BY id DESC LIMIT $4`,
          [c.expID, q, c.intentID ?? -1, limit+1,args.before_id??0,args.query],
        );
        const visible=[];
        for(const row of res.rows.slice(0,limit)){
          try{await resolveGraphNode(c.db,c.taskID,c.expID,Number(row.node_id));visible.push(row);}catch{ /* filtered */ }
        }
        return {
          next_cursor:res.rows.length>limit?Number(res.rows[limit-1]!.id):null,
          ...(res.rows.length>limit?{next:{...args,before_id:Number(res.rows[limit-1]!.id)}}:{}),
          matches: visible.map((r: Record<string, unknown>) => ({
            step_id: Number(r["id"]),
            intent_id: r["node_id"] === null ? null : Number(r["node_id"]),
            worker: r["worker"],
            kind: r["kind"],
            tool: r["tool"],
            summary: String(r["summary"]??"").slice(0,150),
            context: r["context"],
          })),
          hint: "用 get_worker_trace(intent_id, step_ids=[...]) 获取完整步骤内容",
        };
      },
    },
    ctx,
  );
}

// ─── get_worker_trace：某条 work 的过程详情（含最终结论）───────────────────

interface GetTraceArgs { intent_id: number; step_ids?: number[]; include_output?: boolean; offset?: number; after_id?: number; }

export function getWorkerTraceTool(ctx: ToolRunContext) {
  return domainTool<GetTraceArgs>(
    {
      name: "get_worker_trace",
      description:
        "查看某个 work（意图）的执行轨迹：先无 step_ids 列出步骤摘要（看动作与观察，不含模型内心），" +
        "再带 step_ids（≤5 个）取完整内容；include_output=true 额外返回该 work 的最终总结。" +
        "planner 用它判断 exhausted/blocked 意图的实际进度；worker 用它复用他人过程细节。",
      promptSnippet: "读取指定 work 的执行轨迹与结论",
      parameters: {
        type: "object",
        properties: {
          intent_id: { type: "integer", description: "意图 id" },
          step_ids: {
            type: "array",
            items: { type: "integer" },
            maxItems: 5,
            description: "要取完整内容的步骤 id 列表（省略则只列摘要）",
          },
          offset: { type: "integer", minimum: 0, description: "步骤正文 UTF-16 偏移；使用该步骤返回的 next 续读" },
          after_id: { type: "integer", minimum: 0, description: "步骤列表游标，对应 next_cursor，优先使用返回的 next" },
          include_output: { type: "boolean", description: "是否附最终总结，默认 false" },
        },
        required: ["intent_id"],
      },
      readOnly: true,
      async run(args, c) {
        const s = c.db.exploration(c.expID);
        const resolved=await resolveGraphNode(c.db,c.taskID,c.expID,args.intent_id);
        const intent=resolved.node;
        if(intent.kind!=='intent')throw new Error('节点不是意图');

        const listRows = args.step_ids?.length || (args.include_output&&(args.offset??0)>0) ? {rows:[]} : await c.db.query(
          `SELECT id, kind, tool, is_error, summary, created_at FROM activity
           WHERE exploration_id=$1 AND node_id=$2 AND kind NOT IN ('usage','round','thinking') AND id>$3
           ORDER BY id LIMIT 11`,
          [resolved.expID, args.intent_id, args.after_id ?? 0],
        );
        const steps = listRows.rows.slice(0,10).map((r: Record<string, unknown>) => ({
          step_id: Number(r["id"]),
          kind: r["kind"],
          tool: r["tool"],
          is_error: r["is_error"] === true,
          summary: String(r["summary"]??"").slice(0,150),
        }));

        const detail: Record<string, unknown>[] = [];
        if (args.step_ids && args.step_ids.length > 0) {
          const rows = await c.db.query(
            `SELECT id, kind, tool, summary, detail FROM activity
             WHERE exploration_id=$1 AND node_id=$2 AND id=ANY($3::bigint[]) AND kind NOT IN ('usage','round','thinking') ORDER BY id`,
            [resolved.expID, args.intent_id, args.step_ids.slice(0,5)],
          );
          for (const r of rows.rows) {
            const body = (r["detail"] as string | null) ?? (r["summary"] as string | null) ?? "";
            detail.push({
              step_id: Number(r["id"]),
              kind: r["kind"],
              tool: r["tool"],
              body: body.slice(Math.max(0,args.offset ?? 0), Math.max(0,args.offset ?? 0)+350),
              total_chars: body.length,
              next_offset: (args.offset ?? 0)+350<body.length ? (args.offset ?? 0)+350 : null,
              offset_unit:"utf16",
              ...((args.offset??0)+350<body.length?{next:{intent_id:args.intent_id,step_ids:[Number(r.id)],offset:(args.offset??0)+350}}:{}),
            });
          }
        }

        let output: string | undefined;
        if (args.include_output) {
          const row = await c.db.query(
            `SELECT COALESCE(NULLIF(detail,''),summary) summary FROM activity WHERE exploration_id=$1 AND node_id=$2 AND kind='result'
              AND (metadata->>'event_type'='outcome' OR metadata->>'event_type' IS NULL) ORDER BY id DESC LIMIT 1`,
            [resolved.expID, args.intent_id],
          );
          output = (row.rows[0]?.["summary"] as string | undefined) ?? undefined;
        }

        return {
          intent: { id: intent.id, state: intent.state, summary: intent.payload["summary"] },
          steps,
          next_cursor: listRows.rows.length>10 ? Number(listRows.rows[9]!.id) : null,
          ...(listRows.rows.length>10?{next:{intent_id:args.intent_id,after_id:Number(listRows.rows[9]!.id)}}:{}),
          detail,
          final_output: output?.slice(Math.max(0,args.offset??0),Math.max(0,args.offset??0)+1000),
          output_next_offset:output&&(args.offset??0)+1000<output.length?(args.offset??0)+1000:null,
          ...(output&&(args.offset??0)+1000<output.length?{output_next:{intent_id:args.intent_id,include_output:true,offset:(args.offset??0)+1000}}:{}),
        };
      },
    },
    ctx,
  );
}
