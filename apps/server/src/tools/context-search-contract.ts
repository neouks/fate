import {assetFilterProperties} from '../db/asset-context.js';
import {contextQueryProperties,type SearchMatch,type SearchTopic} from './context-search-query.js';
import type {ToolRunContext} from './context.js';
import {ToolResultError} from './errors.js';
import {PLANNER_HISTORY_ROLES} from './planner-history.js';

type SearchSource = 'graph' | 'operations' | 'needs' | 'planner_session';
export interface ContextSearch {
 source?:SearchSource;
 q?:string;
 types?:string[];
 state?:string;
 match?:SearchMatch;
 topic?:SearchTopic;
 observation_type?:string;
 asset_id?:number;
 scope?:'current_assets'|'task';
 intent_id?:number;
 task_id?:number;
 limit?:number;
 cursor?:string;
 roles?:string[];
 include_content?:boolean;
}

const pagination=['limit','cursor'] as const;
const scopeFields=['asset_id','scope','intent_id','task_id'] as const;
const activityUnavailable=['match','topic','observation_type'] as const;
const fieldsBySource={
 graph:['q','types','state',...activityUnavailable,...scopeFields,...pagination],
 operations:[...scopeFields,...pagination],
 needs:[...scopeFields,...pagination],
 planner_session:['q','roles','include_content','task_id',...pagination],
} as const satisfies Record<SearchSource,readonly (keyof ContextSearch)[]>;

function allowedSources(role:string):SearchSource[]{
 if(role==='planner')return ['graph','operations','needs','planner_session'];
 if(role==='worker'||role==='mainagent')return ['graph','operations','needs'];
 return ['graph','needs'];
}

const operationOwnerRule='Worker 的 operations 由宿主绑定到当前意图。通常省略 intent_id；显式提供时必须等于当前意图。';

export function contextSearchParameters(role:string):Record<string,unknown>{
 const sources=allowedSources(role);
 const sourceHint=[
  '先选来源，再填写该来源接受的字段。省略 source 等同于 graph。',
  ...sources.map(source=>`${source} 允许 ${fieldsBySource[source].join('、')}。`),
  ...(role==='worker'?[operationOwnerRule]:[]),
 ].join(' ');
 const properties={
  source:{type:'string',enum:sources,description:sourceHint},
  scope:{type:'string',enum:['current_assets','task'],description:'适用于 graph / operations / needs。graph 默认按当前资产检索；task 扩展到授权的任务范围。'},
  ...contextQueryProperties,
  q:{type:'string',maxLength:200,description:'仅 graph / planner_session。字面关键词，空值按筛选条件列出。'},
  types:{type:'array',items:{type:'string',enum:['fact','finding','intent','goal','hint','digest','activity']},
   description:'仅 graph。operations / needs / planner_session 不接受 types。'},
  state:{type:'string',description:'仅 graph。'},
  asset_id:assetFilterProperties.asset_id,
  intent_id:{type:'integer',minimum:1,description:'graph / needs 可按意图过滤。'+(role==='worker'?operationOwnerRule:'operations 可按当前任务内的意图过滤。')},
  task_id:{type:'integer',minimum:1,description:'operations / needs 省略或使用当前任务；其他来源仍受可读任务范围约束。'},
  limit:{type:'integer',minimum:1,maximum:50},
  cursor:{type:'string',description:'只使用本来源和本次筛选条件返回的下一页游标。'},
  ...(sources.includes('planner_session')?{
   include_content:{type:'boolean',description:'仅 planner_session。可同时读取有限的短原文。'},
   roles:{type:'array',minItems:1,maxItems:6,items:{type:'string',enum:PLANNER_HISTORY_ROLES},
    description:'仅 planner_session。按原始条目的角色筛选。'},
  }:{}),
 };
 return {
  type:'object',properties,required:[],
  // Field types are defined once above. Each alternative closes its own field
  // set, so a property in another source does not become valid in this one.
  oneOf:sources.map(source=>({
   type:'object',
   properties:{source:{const:source},...Object.fromEntries(fieldsBySource[source].map(key=>[key,{}]))},
   ...(source==='graph'?{
    not:{required:['types'],properties:{types:{contains:{const:'activity'}}},
     anyOf:activityUnavailable.map(key=>({required:[key]}))},
   }:{required:['source']}),
   additionalProperties:false,
  })),
 };
}

export function assertContextSearchFilters(args:ContextSearch,ctx:Pick<ToolRunContext,'role'|'taskID'|'intentID'>){
 const source=args.source===undefined?'graph':args.source;
 if(!allowedSources(ctx.role).includes(source))throw new ToolResultError('当前角色不支持所选上下文来源',{
  error_code:'CONTEXT_SEARCH_UNSUPPORTED_SOURCE',
 });
 const allowed:readonly string[]=fieldsBySource[source];
 const forbidden:readonly string[]=source==='graph'&&args.types?.includes('activity')?activityUnavailable:[];
 const fields=Object.keys(args).filter(key=>key!=='source'&&(!allowed.includes(key)||forbidden.includes(key)));
 if(fields.length)throw new ToolResultError(`source=${source} 不支持字段：${fields.join('、')}`,{
  error_code:'CONTEXT_SEARCH_UNSUPPORTED_FIELDS',fields,
 });
 if((source==='operations'||source==='needs')&&args.task_id!==undefined&&args.task_id!==ctx.taskID)
  throw new ToolResultError('此来源仅限当前任务',{error_code:'CONTEXT_SEARCH_TASK_MISMATCH',fields:['task_id']});
 if(source==='operations'&&ctx.role==='worker'&&args.intent_id!==undefined&&args.intent_id!==ctx.intentID)
  throw new ToolResultError('Worker 只能读取自己的操作记录。'+operationOwnerRule,{
   error_code:'CONTEXT_SEARCH_INTENT_MISMATCH',fields:['intent_id'],
  });
}
