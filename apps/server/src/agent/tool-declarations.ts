import {nativeToolRejection} from './native-tools.js';
import {compactToolDeclaration} from './compact-tool-declarations.js';
import {applyToolBindings} from './tool-bindings.js';
import {RETIRED_TOOLS} from './tool-registry.js';
import type {AgentRunnerOptions} from '../pi/runner.js';
import type {Database} from '../db/index.js';
import type {ToolDefinition} from '@earendil-works/pi-coding-agent';

export function compactToolSchema(tool:ToolDefinition):ToolDefinition {
 tool=compactToolDeclaration(tool);
 if(tool.name!=='add_intent')return tool;
 const schema=structuredClone(tool.parameters) as any;
 if(tool.name==='add_intent'){
  const descriptions:Record<string,string>={summary:'必填非空方向与终点',parent_ids:'当前任务已读 fact/finding ID；来源任务用 contract.basis',parent_id:'当前任务单个依据 ID',asset_ids:'资产 ID',priority:'省略/0→5',
   contract:'可选约定及去重',basis:'直接来源任务的证据放这里；使用已读 fact/finding ID 及实际内容版本，不使用回执版本',allowed_tools:'精确执行工具名；不限制写回和已绑定 Skill 文档的读取',intents:'1–4 条，单条也放在数组内；每项必填非空 summary'};
  const visit=(value:any)=>{if(!value||typeof value!=='object')return;for(const [name,property] of Object.entries(value.properties??{}) as [string,any][]){if(descriptions[name])property.description=descriptions[name];visit(property);}if(value.items)visit(value.items);};visit(schema);
 }
 const note=' 父节点不可用 goal/intent；省略则连接任务根事实。';
 return {...tool,description:tool.description.endsWith(note)?tool.description:tool.description+note,parameters:schema};
}
/** Declare every authorized tool before the first request. */
export async function prepareToolDeclarations(db:Database,role:string,options:Pick<AgentRunnerOptions,'customTools'|'toolAllowlist'>){
 const bound=await applyToolBindings(db,role,(options.toolAllowlist??[]).map(name=>({name})));
 const names=[...new Set(bound.map(t=>t.name))].filter(name=>!nativeToolRejection(role,name)&&!RETIRED_TOOLS.has(name));
 return {toolAllowlist:names,customTools:(options.customTools??[]).filter(t=>names.includes(t.name)).map(t=>({...compactToolSchema(t),exposure:'direct' as const}))};
}
