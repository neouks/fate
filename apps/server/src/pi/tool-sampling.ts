import {tlsKey} from './profile-tls.js';
import {createHash} from 'node:crypto';
import {makeStrictJsonSchema} from '@earendil-works/pi-ai/api/constrained-sampling';
import type {ProfileLike} from './providerFromProfile.js';
import type {Database} from '../db/index.js';

export type ToolConstraintStatus='probe_passed'|'not_enforced'|'unavailable'|'untested';
export interface ToolConstraintCapability {
  status:ToolConstraintStatus;
  probe_version?:2;
  fingerprint:string;
  checked_at:number;
  diagnostic:string;
}
const CAPABILITY_TTL=24*60*60*1000;
export function toolConstraintFingerprint(p:ProfileLike){
  // No credentials or endpoint query strings are persisted in diagnostics.
  return createHash('sha256').update(JSON.stringify([p.baseURL,p.model.trim(),p.format??'openai',p.apiKey.trim(),
    p.proxy??'',...(p.tls&&Object.keys(p.tls).length?[tlsKey(p.tls)]:[]),p.streaming!==false,p.sessionHeaderKey??'',p.thinkingType??'',p.reasoningEffort??'',p.maxTokensField??''])).digest('hex');
}
export function currentToolCapability(p:ProfileLike,value?:ToolConstraintCapability):ToolConstraintCapability|undefined{
  return value&&['probe_passed','not_enforced','unavailable'].includes(value.status)&&(value.status!=='probe_passed'||value.probe_version===2)&&value.fingerprint===toolConstraintFingerprint(p)
    &&Number.isFinite(value.checked_at)&&Date.now()-value.checked_at>=0&&Date.now()-value.checked_at<CAPABILITY_TTL?value:undefined;
}
export async function readToolCapability(db:Database,p:ProfileLike){
  try{return currentToolCapability(p,JSON.parse(await db.platform().getSetting(`llm_tool_constraints_v1:${p.id}`)??'null'));}
  catch{return undefined;}
}
export async function saveToolCapability(db:Database,p:ProfileLike,value:ToolConstraintCapability){
  if(p.id<=0)return;
  const saved=await db.platform().profileByID(p.id);
  if(saved&&currentToolCapability(saved,value))await db.platform().setSetting(`llm_tool_constraints_v1:${p.id}`,JSON.stringify(value));
}

// The final payload hook runs after PI's own provider compatibility checks.
// Keep the same keyword restrictions and budget nullable unions across tools.
const anthropicUnsupported=new Set(['minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf',
  'maxItems','uniqueItems','minContains','maxContains','minProperties','maxProperties']);
const anthropicFormats=new Set(['date-time','time','date','duration','email','hostname','uri','ipv4','ipv6','uuid']);
function unionCount(schema:Record<string,unknown>):number{
  const variants=Array.isArray(schema.anyOf)?schema.anyOf:[];
  const children=[...variants,...Object.values(schema.properties??{}),schema.items];
  return Number(variants.length>0||Array.isArray(schema.type))+
    children.reduce((count:number,child)=>count+(child&&typeof child==='object'?unionCount(child):0),0);
}

type Rule=Record<string,unknown>;
function allowsNull(rule:Rule):boolean{
  return rule.type==='null'||Array.isArray(rule.type)&&rule.type.includes('null')||
    rule.const===null||Array.isArray(rule.enum)&&rule.enum.includes(null)||
    Array.isArray(rule.anyOf)&&rule.anyOf.some(allowsNull);
}

// PI closes every object and makes optional fields required in strict mode.
// An open map would become {}, and a nullable field could no longer distinguish
// "leave unchanged" from "clear". Neither conversion can be reversed at dispatch.
function losesInputChoices(rule:Rule):boolean{
  if(rule.type==='array'&&rule.items&&losesInputChoices(rule.items as Rule))return true;
  if(rule.type!=='object')return false;
  const fields=Object.entries((rule.properties??{}) as Record<string,Rule>);
  if(!fields.length&&rule.additionalProperties!==false)return true;
  const required=new Set(Array.isArray(rule.required)?rule.required:[]);
  return fields.some(([key,child])=>(!required.has(key)&&allowsNull(child))||losesInputChoices(child));
}

/** Only a successful end-to-end probe enables strict requests. Schemas that
 * cannot be represented are left intact; never drop required/oneOf/not to make
 * a provider accept them. The executor always retains the original schema. */
export function applyToolSampling(body:Record<string,unknown>,profile:ProfileLike){
  if(!Array.isArray(body.tools)||!body.tools.length)return body;
  if(currentToolCapability(profile,profile.toolConstraints)?.status!=='probe_passed')return body;
  const anthropic=profile.format==='anthropic';
  const deepseek=/^deepseek-/i.test(profile.model);
  let strictCount=0,unions=0;
  const tools=body.tools.map((entry:any)=>{
    const fn=entry.function??entry;
    const schema=anthropic?fn.input_schema:fn.parameters;
    if(!schema)return entry;
    if(fn.strict===true){strictCount++;return entry;} // explicit diagnostic probes
    let compiled:Record<string,unknown>|undefined;
    if(!anthropic||strictCount<20){
      try{
        const candidate=makeStrictJsonSchema(schema,(key,value)=>
          (deepseek&&['minLength','maxLength','format'].includes(key))||
          (anthropic&&(anthropicUnsupported.has(key)||key==='minItems'&&value!==0&&value!==1||
            key==='format'&&!anthropicFormats.has(String(value)))));
        const cost=anthropic?unionCount(candidate):0;
        if(unions+cost<=16&&!losesInputChoices(schema)){compiled=candidate;unions+=cost;}
      }
      catch{/* Unsupported schemas remain authoritative and locally validated. */}
    }
    if(compiled)strictCount++;
    const next={...fn,...(compiled?{strict:true,[anthropic?'input_schema':'parameters']:compiled}:anthropic?{}:{strict:false})};
    return entry.function?{...entry,function:next}:next;
  });
  // DeepSeek's beta endpoint requires every function to use strict mode. Mixed
  // declarations must stay non-strict rather than fail the entire request.
  if(deepseek&&strictCount!==tools.length)return body;
  return {...body,tools,...(strictCount>0&&!anthropic?{parallel_tool_calls:false}:{})};
}

export function toolSamplingDiagnostics(payload:Record<string,unknown>){
  const tools=Array.isArray(payload.tools)?payload.tools:[];
  const functions=tools.map((t:any)=>t.function??t).filter((t:any)=>t.parameters||t.input_schema);
  return {declared:functions.length,strict_requested:functions.filter((t:any)=>t.strict===true).length,
    locally_validated_only:functions.filter((t:any)=>t.strict!==true).length};
}
