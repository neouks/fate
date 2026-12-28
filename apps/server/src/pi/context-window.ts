import {tlsKey,type ProfileTLS} from './profile-tls.js';
import {ANTHROPIC_MODELS} from '@earendil-works/pi-ai/providers/anthropic.models';
import {DEEPSEEK_MODELS} from '@earendil-works/pi-ai/providers/deepseek.models';
import {GOOGLE_MODELS} from '@earendil-works/pi-ai/providers/google.models';
import {MISTRAL_MODELS} from '@earendil-works/pi-ai/providers/mistral.models';
import {OPENAI_MODELS} from '@earendil-works/pi-ai/providers/openai.models';
import {XAI_MODELS} from '@earendil-works/pi-ai/providers/xai.models';
import type {Database} from '../db/index.js';

export const DEFAULT_CONTEXT_WINDOW=128_000;
export const MAX_CONTEXT_K=16_777;
export type WindowReading={tokens:number;source:'provider'|'metadata'};
export type WindowRoute={model:string;baseURL:string;format?:string;proxy?:string;tls?:ProfileTLS;apiKey?:string};
export const WINDOW_SETTING_PREFIX='llm_context_window_v1:';
export const windowSetting=(id:number)=>WINDOW_SETTING_PREFIX+id;
export function validWindow(n:unknown):n is number{
  return typeof n==='number'&&Number.isSafeInteger(n)&&n>=1024&&n<=MAX_CONTEXT_K*1000;
}
export function readWindow(value:unknown):WindowReading|undefined{
  if(typeof value!=='string')return;
  try{
    const row=JSON.parse(value);
    if(validWindow(row?.tokens)&&(row.source==='provider'||row.source==='metadata'))return {tokens:row.tokens,source:row.source};
  }catch{/* Ignore corrupt cache entries. */}
}

// Exact IDs only. A relay may expose the same name at a different capacity.
const catalog=new Map<string,number>();
for(const models of [ANTHROPIC_MODELS,DEEPSEEK_MODELS,GOOGLE_MODELS,MISTRAL_MODELS,OPENAI_MODELS,XAI_MODELS]){
  for(const model of Object.values(models)){
    if(validWindow(model.contextWindow))catalog.set(model.id,Math.min(catalog.get(model.id)??Infinity,model.contextWindow));
  }
}
export function automaticWindow(model:string,reading?:WindowReading){
  if(reading&&validWindow(reading.tokens))return reading;
  const tokens=catalog.get(model.trim());
  return tokens?{tokens,source:'catalog' as const}:{tokens:DEFAULT_CONTEXT_WINDOW,source:'default' as const};
}

// Only explicit limits from provider errors qualify. Never infer a window from
// request size, usage, completion limits, rate limits or a successful response.
export function reportedWindow(error:string):number|undefined{
  if(/\b429\b|rate[_ -]?limit|per minute|quota|限流/i.test(error))return;
  const match=error.match(/\bmaximum context (?:length|window(?: size)?) (?:is|of) ([\d,]+) tokens?\b/i)
    ??error.match(/\bprompt is too long:\s*[\d,]+ tokens?\s*>\s*([\d,]+) maximum\b/i)
    ??error.match(/\bconfigured context size is ([\d,]+) tokens?\b/i);
  if(!match||!/^([1-9]\d*|[1-9]\d{0,2}(,\d{3})+)$/.test(match[1]!))return;
  const tokens=Number(match[1]!.replaceAll(',',''));
  return validWindow(tokens)?tokens:undefined;
}

export function sameRoute(a:WindowRoute,b:WindowRoute){
  return a.model.trim()===b.model.trim()&&a.baseURL===b.baseURL&&(a.format??'openai')===(b.format??'openai')
    &&tlsKey(a.tls)===tlsKey(b.tls)&&(a.proxy??'').trim()===(b.proxy??'').trim()&&(a.apiKey??'').trim()===(b.apiKey??'').trim();
}

// Serialize with profile edits. An old request must not calibrate the new route.
export async function rememberWindow(db:Database,route:WindowRoute&{id:number},reading:WindowReading){
  if(!(route.id>0)||!validWindow(reading.tokens))return;
  return db.transaction(async tx=>{
    const row=(await tx.query(`SELECT model,format,COALESCE(base_url,'') AS "baseURL",proxy,tls,api_key AS "apiKey"
      FROM llm_profiles WHERE id=$1 FOR NO KEY UPDATE`,[route.id])).rows[0];
    if(!row||!sameRoute(row as WindowRoute,route))return;
    const key=windowSetting(route.id);
    const previous=readWindow(await tx.platform().getSetting(key));
    if(previous?.source==='provider'&&reading.source!=='provider')return previous;
    if(previous?.tokens!==reading.tokens||previous.source!==reading.source)
      await tx.platform().setSetting(key,JSON.stringify(reading));
    return reading;
  });
}
