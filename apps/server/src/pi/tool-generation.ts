import {projectToolContext} from './tool-batch.js';
/** A request-only view of the tools that survived authorization. Never turn
 * schema annotations, examples or model output into executable defaults. */
type Row = Record<string,unknown>;
const object = (v:unknown):v is Row => !!v && typeof v==='object' && !Array.isArray(v);
const identifier = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
export const TOOL_OUTLINE_HEADER = '【参数层级】';
const branches = ['oneOf','anyOf','allOf','if','then','else','not','$ref','dependencies','dependentRequired','dependentSchemas'];

// Preserve every keyword. Reorder schema properties only, never examples,
// enum values, literal property names or the order of union alternatives.
function orderedSchema(rule:unknown,depth=0):unknown {
  if(!object(rule)||depth>24)return rule;
  const out={...rule};
  const properties=rule.properties;
  if(object(properties)){
    const required=Array.isArray(rule.required)?rule.required.filter((key):key is string=>
      typeof key==='string'&&Object.hasOwn(properties,key)):[];
    const keys=new Set([...required,...Object.keys(properties)]);
    out.properties=Object.fromEntries([...keys].map(key=>[key,orderedSchema(properties[key],depth+1)]));
  }
  if(object(rule.items))out.items=orderedSchema(rule.items,depth+1);
  for(const key of ['oneOf','anyOf','allOf','prefixItems']){
    const choices=rule[key];
    if(Array.isArray(choices))out[key]=choices.map(child=>orderedSchema(child,depth+1));
  }
  return out;
}

// Only translate the exact required/forbidden combinations we understand.
// In particular not(required:[a,b]) forbids the pair, not either field alone.
function alternatives(rule:Row):string|undefined {
  const choices=rule.oneOf,properties=rule.properties;
  if(!Array.isArray(choices)||choices.length<2||choices.length>4||!object(properties))return;
  const names=(v:unknown):v is string[]=>Array.isArray(v)&&v.length>0&&v.length<=16&&
    v.every(k=>typeof k==='string'&&identifier.test(k)&&Object.hasOwn(properties,k));
  function singleFieldOptions(list:unknown):string[]|undefined {
    if(!Array.isArray(list)||!list.length||list.length>12)return;
    const fields:string[]=[];
    for(const item of list){
      if(!object(item)||Object.keys(item).length!==1||!names(item.required)||item.required.length!==1)return;
      fields.push(item.required[0]!);
    }
    return fields;
  }
  const variants:string[]=[];
  for(const choice of choices){
    if(!object(choice)||!names(choice.required)||Object.keys(choice).some(k=>!['required','not','anyOf'].includes(k)))return;
    const parts=['必填 '+choice.required.join(',')];
    if(choice.anyOf!==undefined){
      const some=singleFieldOptions(choice.anyOf);
      if(!some)return;
      parts.push('至少一项 '+some.join(','));
    }
    if(choice.not!==undefined){
      const deny=choice.not;
      if(!object(deny)||Object.keys(deny).length!==1)return;
      const excluded=singleFieldOptions(deny.anyOf??[deny]);
      if(!excluded)return;
      parts.push('不传 '+excluded.join(','));
    }
    variants.push(parts.join('，'));
  }
  return '分支只选一组（'+variants.join('）或（')+'）';
}

// Keep the outline local to its tool. No copied descriptions, defaults, user
// data or generated example values. Skip ambiguous or open object shapes.
function outline(schema:Row):string {
  const variants=alternatives(schema);
  const hints:string[]=variants?[variants]:[];
  let visited=0;
  function visit(rule:unknown,path:string,depth:number){
    if(!object(rule)||depth>6||++visited>96||hints.length>=10)return;
    const complex=branches.some(key=>Object.hasOwn(rule,key));
    if(rule.type==='array'&&object(rule.items)){
      visit(rule.items,path+'[]',depth+1);
      return;
    }
    if(path&&(rule.type==='integer'||rule.type==='number')&&!complex){
      const low=rule.minimum,high=rule.maximum;
      const bounds=[typeof low==='number'?'≥'+low:'',typeof high==='number'?'≤'+high:''].filter(Boolean);
      if(bounds.length)hints.push(path+' '+bounds.join(' 且 '));
      return;
    }
    if(rule.type!=='object'||!object(rule.properties))return;
    const keys=Object.keys(rule.properties);
    if(path&&!complex&&rule.additionalProperties===false&&!rule.patternProperties&&keys.length&&
      keys.every(key=>identifier.test(key))){
      const required=new Set(Array.isArray(rule.required)?rule.required:[]);
      const mandatory=keys.filter(key=>required.has(key)),optional=keys.filter(key=>!required.has(key));
      if(keys.length<=20)hints.push(path+'{'+[mandatory.length?'必填 '+mandatory.join(','):'',optional.length?'可选 '+optional.join(','):''].filter(Boolean).join(' / ')+'}');
    }
    for(const [key,child] of Object.entries(rule.properties)){
      if(visited>=96)break;
      if(identifier.test(key))visit(child,path?path+'.'+key:key,depth+1);
    }
  }
  visit(schema,'',0);
  let text='';
  for(const hint of hints){
    const next=(text?text+'；':TOOL_OUTLINE_HEADER)+hint;
    if(Buffer.byteLength(next)<=640)text=next;
  }
  return text;
}

function generationTool(tool:unknown):unknown {
  if(!object(tool))return tool;
  if(tool.type==='namespace'&&Array.isArray(tool.tools))return {...tool,tools:tool.tools.map(generationTool)};
  if(tool.type==='function'&&object(tool.function))return {...tool,function:generationTool(tool.function)};
  if(tool.type!==undefined&&tool.type!=='function'&&tool.type!=='custom')return tool;
  const key=object(tool.input_schema)?'input_schema':object(tool.parameters)?'parameters':undefined;
  if(!key||typeof tool.name!=='string')return tool;
  const schema=orderedSchema(tool[key]) as Row;
  const description=tool.description;
  const guide=typeof description==='string'&&!description.includes(TOOL_OUTLINE_HEADER)&&tool.strict!==true?outline(schema):'';
  return {...tool,[key]:schema,...(guide&&Array.from(description+' '+guide).length<=1024?{description:description+' '+guide}:{})};
}

export function prepareToolGeneration(payload:unknown):unknown {
  if(!object(payload)||!Array.isArray(payload.tools)||!payload.tools.length)return payload;
  return projectToolContext({...payload,tools:payload.tools.map(generationTool)});
}
