import {createHash} from 'node:crypto';
import upstream from './fixtures/series-exact/upstream.json' with {type:'json'};
import adaptations from './fixtures/series-exact/tool-adaptations.json' with {type:'json'};
import {RECORD_FACT_GUIDANCE} from '../tools/input-contracts.js';

export const SERIES_PROMPT_COMMIT=upstream.commit;
export const SERIES_PROMPT_KEYS=['goals','planner','mainagent','worker','auto','pentest','reporter'] as const;
export type SeriesRole=typeof SERIES_PROMPT_KEYS[number];
export type SeriesPromptKey=keyof typeof upstream.entries;
export const SERIES_ORIGINAL_PROMPTS=upstream.entries;
export const SERIES_TOOL_ADAPTATIONS=adaptations;
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');

/** Only reviewed exact substitutions may differ from the pinned upstream source. */
export function adaptedSeriesPrompt(key:SeriesPromptKey):string {
 const entry=upstream.entries[key];
 if(hash(entry.text)!==entry.sha256)throw new Error(`Series source changed: ${key}`);
 let text:string=entry.text;
 for(const change of adaptations.filter(change=>change.prompt===key)){
  const count=text.split(change.from).length-1;
  if(count!==change.occurrences)throw new Error(`Series tool adaptation no longer matches: ${key}: ${change.from}`);
  text=text.replaceAll(change.from,change.to);
 }
 return text;
}
export const SERIES_ROLE_PROMPTS=Object.fromEntries(SERIES_PROMPT_KEYS.map(key=>[key,adaptedSeriesPrompt(key)])) as Record<SeriesRole,string>;
export const SERIES_WRAPUPS=Object.fromEntries(SERIES_PROMPT_KEYS.map(key=>[key,adaptedSeriesPrompt(
 key==='planner'?'planner_wrapup':key==='worker'?'worker_wrapup':key==='mainagent'?'mainagent_wrapup':'generic_wrapup')])) as Record<SeriesRole,string>;
export const SERIES_TIMEOUTS={worker:adaptedSeriesPrompt('worker_timeout'),planner:adaptedSeriesPrompt('planner_timeout')};

/** Upstream code-owned tails. Tool declarations provide the remaining FATE contracts. */
export function seriesHostProtocol(role:string):string {
 const blocks=[adaptedSeriesPrompt('language')];
 if(role==='goals')blocks.push(adaptedSeriesPrompt('goals_tools'));
 if(role==='planner')blocks.push(adaptedSeriesPrompt('planner_tools'));
 if(role==='mainagent')blocks.push(adaptedSeriesPrompt('main_dispatch'),adaptedSeriesPrompt('main_cancel'),'\n'+adaptedSeriesPrompt('main_asset_tools'));
 if(role==='worker')blocks.push(adaptedSeriesPrompt('worker_result'));
 return blocks.join('');
}
export function seriesArtifactPrompt(role:string,cwd:string):string {
 if(role==='goals')return '';
 const key=role==='worker'?'worker_artifacts':['planner','mainagent'].includes(role)?'task_artifacts':'chat_artifacts';
 return adaptedSeriesPrompt(key).replace('{{WorkDir}}',()=>cwd);
}

/** Post-artifact upstream blocks, gated by the FATE tools actually bound. */
export function seriesExecutionPrompt(role:string,tools:readonly string[]):string {
 const blocks:string[]=[];
 if(role==='planner')blocks.push(adaptedSeriesPrompt('planner_retrieval'));
 if(role==='worker')blocks.push(adaptedSeriesPrompt('worker_start'));
 if((role==='planner'||role==='worker')&&tools.includes('todo_write'))blocks.push(adaptedSeriesPrompt('checkpoint'));
 return blocks.join('');
}
export function seriesTrafficPrompt(role:string,tools:readonly string[]):string {
 return role==='worker'&&tools.includes('traffic_search')&&tools.includes('context_get')?adaptedSeriesPrompt('worker_traffic'):'';
}

export function seriesRuntimeToolPrompt(role:string,cwd:string,tools:readonly string[],stableContext=false):string {
 if(role==='reporter')return '';
 const artifacts=stableContext&&role!=='goals'
  ? '\n工作文件只写宿主执行上下文指定的 cwd，使用相对路径，不写 /tmp 或其他 Agent 的目录。scripts/ 放脚本，outputs/ 放需保留的结果，tmp/ 放可清理的临时文件；目录不存在时按需创建。工作文件不替代已发布事实和证据。\n'
  :seriesArtifactPrompt(role,cwd);
 return seriesTrafficPrompt(role,tools)+artifacts+seriesExecutionPrompt(role,tools)+
  (tools.includes('record_fact')?'\n【当前事实工具协议】'+RECORD_FACT_GUIDANCE+' 历史示例的输入结构以本轮工具声明为准。\n':'');
}
