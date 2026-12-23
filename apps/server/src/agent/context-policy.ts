import {SettingsManager} from '@earendil-works/pi-coding-agent';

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
export function roleContextPolicy(role:ContextRole,contextWindow:number,configured?:string|null,outputLimit=0) {
  const requested=configured==null||configured===''?0:Number(configured);
  if(!Number.isSafeInteger(requested)||requested<0||requested>1_000_000||requested>0&&requested<8192)
    throw new Error(`${role}_context_budget_tokens 必须为 8192–1000000 的整数；0 使用 PI 自动压缩`);
  const version='pi-native-v1';
  if(contextWindow<=0)return {version,mode:'capacity' as const};
  // Use PI's native trigger unless the window cannot fit its default reserve
  // and recent history, or the operator explicitly chose an earlier threshold.
  const small=contextWindow<=defaults.reserveTokens+defaults.keepRecentTokens;
  const nativeReserve=small?Math.min(defaults.reserveTokens,Math.floor(contextWindow/4)):defaults.reserveTokens;
  const reserve=Math.min(contextWindow-1,Math.max(nativeReserve,outputLimit));
  const threshold=Math.max(1,Math.min(requested||contextWindow,contextWindow-reserve));
  const keepRecentTokens=recentHistoryBudget(threshold);
  return {version,role,requested,mode:'working_set' as const,thresholdTokens:threshold,
    budgetSource:requested?'configured' as const:'automatic' as const,
    compactionSettings:{reserveTokens:contextWindow-threshold,keepRecentTokens}};
}
