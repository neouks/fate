import {SettingsManager} from '@earendil-works/pi-coding-agent';
import type {Database} from '../db/index.js';

export type ContextRole = 'planner' | 'worker';
const defaults=SettingsManager.inMemory().getCompactionSettings();

// A replacement summary invalidates the prefix for every retained message.
// Target one eighth of the usable window, keeping 8 Ki tokens of recent text
// when possible. Small windows never spend over a quarter on that tail.
// PI still chooses the actual turn boundary and keeps call/result pairs intact.
function recentHistoryBudget(threshold:number){
  const target=Math.max(8192,Math.floor(threshold/8));
  return Math.max(1,Math.min(defaults.keepRecentTokens,Math.floor(threshold/4),target));
}

/** Separate working-set targets; never override the provider's real capacity. */
export function roleContextPolicy(role:ContextRole,contextWindow:number,configured?:string|null,outputLimit=0,disabled=false) {
  const requested=configured==null||configured===''?0:Number(configured);
  if(!Number.isSafeInteger(requested)||requested<0||requested>1_000_000||requested>0&&requested<8192)
    throw new Error(`${role}_context_budget_tokens 必须为 8192–1000000 的整数；0 使用 PI 自动压缩`);
  const version='pi-native-v1';
  if(contextWindow<=0)return {version,mode:'capacity' as const,compactionSettings:{enabled:!disabled}};
  // Use PI's native trigger unless the window cannot fit its default reserve
  // and recent history, or the operator explicitly chose an earlier threshold.
  const small=contextWindow<=defaults.reserveTokens+defaults.keepRecentTokens;
  const nativeReserve=small?Math.min(defaults.reserveTokens,Math.floor(contextWindow/4)):defaults.reserveTokens;
  const reserve=Math.min(contextWindow-1,Math.max(nativeReserve,outputLimit));
  const threshold=Math.max(1,Math.min(requested||contextWindow,contextWindow-reserve));
  const keepRecentTokens=recentHistoryBudget(threshold);
  return {version,role,requested,mode:'working_set' as const,thresholdTokens:threshold,
    budgetSource:requested?'configured' as const:'automatic' as const,
    compactionSettings:{enabled:!disabled,reserveTokens:contextWindow-threshold,keepRecentTokens}};
}

/** An absent or malformed setting must never opt a session into summarization. */
export async function compactionDisabled(db:Database){
  const raw=await db.platform().getSetting('context_compaction_disabled');
  return raw!=='false'&&raw!=='0';
}

type CompactionOptions={compactionSettings?:{enabled?:boolean};allowCompaction?:()=>Promise<boolean>};
/** PI swallows extension exceptions: failure to read the switch must cancel, not allow, a summary. */
export async function isCompactionAllowed(options:CompactionOptions){
  if(options.compactionSettings?.enabled===false)return false;
  try{return await options.allowCompaction?.()!==false;}catch{return false;}
}

// PI can persist a context_edit for a failed response BEFORE session_before_compact.
// Fence recovery at message delivery and on restore, before PI can omit that response.
export async function guardRecovery(options:CompactionOptions,settings:SettingsManager,stop?:string){
  if((stop==='error'||stop==='length')&&settings.getCompactionEnabled()&&!await isCompactionAllowed(options)){
    settings.applyOverrides({compaction:{enabled:false}});
  }
}
