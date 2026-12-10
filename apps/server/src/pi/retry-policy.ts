import {SettingsManager} from '@earendil-works/pi-coding-agent';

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
  return /invalid.?api.?key|unauthori|insufficient|quota|credit|balance|billing|out of budget/i.test(error)||[401,402,403,404].includes(status);
}
