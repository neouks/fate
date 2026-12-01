import {INTENT_GRANULARITY_GUIDANCE} from './intent-granularity.js';

// Reviewed text substitutions only. Never truncate unknown descriptions, alter
// validation keywords, or replace user-authored prose by a generated summary.
const replacements=new Map<string,string>([
 ['Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to 2000 lines or 50KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.',
  'Read text or images (jpg/png/gif/webp/bmp; attached). Text is capped at 2000 lines or 50KB, whichever comes first. Use offset/limit and continue until complete when the full file is needed.'],
 ['Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.',
  'Edit one file by exact replacement. Each edits[].oldText must uniquely match the original file without overlap. Merge edits to the same block/nearby lines; do not join distant edits with large unchanged regions.'],
 ['One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.',
  'Replacements match the original file, not intermediate edits. No overlap/nesting; merge edits to the same block or nearby lines.'],
 ['Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.',
  'Exact, unique original-file text; must not overlap another edits[].oldText.'],
 ['一句话概括当前意图的结论。若实际观察到值得 Planner 跟进的范围外线索，在同一 summary 末尾加“另有待规划线索（未验证）”及线索对象，便于 Planner 从索引发现；没有线索不添加。',
  '一句话概括本意图结论。有实际观察到的范围外待规划线索才在末尾加“另有待规划线索（未验证）”及对象，供 Planner 索引发现。'],
 ['汇总支撑结论的相关观察、验证方法、细节和限制，标明各观察的条件及不确定性。有待规划线索时注明实际观察、原文来源、未验证部分和后续问题；线索不是本意图的新验收项，不自行验证。',
  '汇总相关观察、方法、细节、限制、条件及不确定性。待规划线索注明观察、原文来源、未验证部分和后续问题；不视为本意图验收项，不自行验证。'],
 ['Filter files by glob pattern, relative to path, e.g. \'*.ts\', \'src/**/*.ts\' or \'**/*.spec.ts\'. A pattern without \'/\' matches file names at any depth',
  'Glob relative to path (e.g. *.ts, src/**/*.ts). Without /, matches filenames at any depth.'],
]);
const conciseIntent='【意图粒度与依赖】每条仅解决一个可独立验收的问题，写明问题、必要证据及停止条件；得出结论或受阻后写回退出。取证、核真和必要确认可属同题，不按请求/步骤/字数拆单；多个验收项须支持同一结论。同资产的不同问题分别验收，不兼顾其他站点或顺便全面探测；独立且前置已满足的问题可同批派单，不凑数。依赖当前结果的后续工作先记等待计划（有 todo_write 就用，否则说明缺失条件及恢复时机），不得建意图保存计划或提前派单，也不在 summary/objective/acceptance 写“若成功则继续”。证据返回后读事实、核对授权与剩余目标，再为必要的后续问题另派并引用证据；中间结果不扩大授权。例如登录验证以成立与否、必要身份确认、证据及已测范围为止；登录后的上传/模板/数据库另派，不能换短标题或用纠偏追加后续阶段。';

export function compactToolDeclaration<T extends {name:string;description:string;parameters:unknown}>(tool:T):T {
 const parameters=structuredClone(tool.parameters);
 const visit=(value:unknown)=>{
  if(!value||typeof value!=='object')return;
  if(Array.isArray(value)){for(const child of value)visit(child);return;}
  const object=value as Record<string,unknown>;
  if(typeof object.description==='string')object.description=replacements.get(object.description)??object.description;
  // Only visit schema locations, never examples, defaults, enum or const data.
  for(const key of ['properties','patternProperties','$defs','definitions','dependentSchemas']){
   const children=object[key];if(children&&typeof children==='object')for(const child of Object.values(children))visit(child);
  }
  for(const key of ['items','prefixItems','additionalProperties','anyOf','oneOf','allOf','not','if','then','else','contains'])visit(object[key]);
 };
 visit(parameters);
 let description=replacements.get(tool.description)??tool.description;
 if(tool.name==='add_intent')description=description.replaceAll(INTENT_GRANULARITY_GUIDANCE,conciseIntent);
 return {...tool,description,parameters};
}

/** Native SDK tools bypass the domain loadout; apply the same text-only edits
 * at the wire boundary without replacing their executors or validators. */
export function compactWireToolDeclarations(payload:unknown):unknown {
 if(!payload||typeof payload!=='object')return payload;
 const compact=(tool:any):any=>{
  if(!tool||typeof tool!=='object')return tool;
  if(tool.type==='namespace'&&Array.isArray(tool.tools))return {...tool,tools:tool.tools.map(compact)};
  if(tool.type==='function'&&tool.function)return {...tool,function:compact(tool.function)};
  const key=tool.input_schema?'input_schema':tool.parameters?'parameters':undefined;
  if(!key||typeof tool.name!=='string'||typeof tool.description!=='string')return tool;
  const result=compactToolDeclaration({name:tool.name,description:tool.description,parameters:tool[key]});
  return {...tool,description:result.description,[key]:result.parameters};
 };
 const body=payload as Record<string,unknown>;
 return {...body,...(Array.isArray(body.tools)?{tools:body.tools.map(compact)}:{})};
}
