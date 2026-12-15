/** Keep provider diagnostics bounded and safe for durable activity previews. */
export function diagnosticText(value:unknown){
  return (value instanceof Error?value.message:String(value??''))
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi,'$1[redacted]@')
    .replace(/\b(?:Bearer|Basic)\s+[^\s"',;]+|\bsk-[\w.-]+/gi,'[redacted]')
    .replace(/(["']?(?:x-api-key|api[_-]?key|access_token|token|password|secret|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;}]+)/gi,'$1[redacted]')
    .replace(/\0/g,'').trim().slice(0,2000);
}

export class ModelResponseError extends Error {}
export const isRequestTimeout=(message:string)=>/\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_\w*TIMEOUT|TimeoutError|time(?:d\s*)?out)\b|请求超时|连接超时|响应超时/i.test(message);
