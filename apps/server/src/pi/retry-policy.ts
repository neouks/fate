import {SettingsManager} from '@earendil-works/pi-coding-agent';
import {isContextOverflow,isRetryableAssistantError,type AssistantMessage} from '@earendil-works/pi-ai';
import {isRequestTimeout} from './diagnostic.js';

const defaults=SettingsManager.inMemory().getRetrySettings();
type SavedRetry={attempts?:number;interval_ms?:number};
/** Translate existing operator budgets into PI settings; PI owns classification,
 * backoff, cancellation and replay. Zero retains the native default. */
export function nativeRetrySettings(local?:SavedRetry,global?:SavedRetry):ReturnType<SettingsManager['getRetrySettings']> {
  const attempts=local?.attempts||global?.attempts;
  const interval=local?.interval_ms||global?.interval_ms;
  return {...defaults,
    ...(attempts&&Number.isFinite(attempts)?{maxRetries:Math.max(0,Math.min(20,Math.floor(attempts)))}:{}),
    ...(interval&&Number.isFinite(interval)&&interval>0?{baseDelayMs:Math.min(interval,3_600_000),maxAgentDelayMs:Math.min(interval,3_600_000)}:{}),
  };
}
/** Account routing is a Fate capability, separate from PI's transient retries. */
export function isCredentialError(error:string) {
  const status=Number(error.match(/(?:HTTP\s*|status(?:\s*code)?[\s:=]*|^)([45]\d\d)\b/i)?.[1]);
  return /invalid.?api.?key|unauthori|insufficient[ _-]?(?:quota|balance|funds|credits?)|quota.{0,25}(?:exhaust|not enough|exceed)|exceed.{0,25}quota|credit balance|billing.hard.limit|out of budget|余额不足|额度不足|配额不足|欠费/i.test(error)||[401,402,403,404].includes(status);
}

// Only optional, threshold-triggered maintenance may be deferred. The model
// window and reply budget here belong to the selected profile, not the router.
export interface SummaryTarget {
  contextWindow:number;
  outputLimit:number;
  cooldown:{until:number};
}

export function summaryFailure(message:AssistantMessage,status?:number){
  if(message.stopReason==='length')return 'length';
  if(message.stopReason!=='error')return;
  const error=message.errorMessage??'';
  if(isCredentialError(error)||/余额不足|额度不足|配额不足|欠费/.test(error)||isContextOverflow(message))return;
  if(status===529)return 'overload';
  if(status===429)return isRetryableAssistantError(message)?'overload':undefined;
  if(status===408||status===504)return 'timeout';
  if(status!==undefined&&status>=400&&status<500)return;
  if(isRequestTimeout(error))return 'timeout';
  if(isRetryableAssistantError(message))return 'transient';
}
