import {isContextOverflow,type AssistantMessage} from '@earendil-works/pi-ai';

/** Keep provider diagnostics bounded and safe for durable activity previews. */
export function diagnosticText(value:unknown){
  return (value instanceof Error?value.message:String(value??''))
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi,'$1[redacted]@')
    .replace(/\b(?:Bearer|Basic)\s+[^\s"',;]+|\bsk-[\w.-]+/gi,'[redacted]')
    .replace(/(["']?(?:x-api-key|api[_-]?key|access_token|token|password|secret|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;}]+)/gi,'$1[redacted]')
    .replace(/\0/g,'').trim().slice(0,2000);
}

export function outputLimitDiagnostic(message:{usage:{output:number;reasoning?:number};content:readonly {type:string;text?:string}[]}){
  const {output,reasoning}=message.usage;
  const empty=!message.content.some(part=>part.type==='toolCall'||part.type==='text'&&part.text?.trim());
  return `模型响应达到输出上限（输出 ${output} token${reasoning===undefined?'':`，其中推理 ${reasoning} token`}）`+
    (empty?'，未生成正文或工具调用；请核对输出预算与思考强度。':'，返回内容可能不完整。');
}

export class ModelResponseError extends Error {}
export class ContextLimitError extends ModelResponseError {}

/** A successful reply is usable even if the configured window underestimates the provider. */
export function contextLimitReached(message:AssistantMessage,window:number){
  if(message.stopReason==='length'){
    if(message.content.some(part=>part.type==='toolCall'||part.type==='text'&&part.text.trim()))return false;
    const {input,cacheRead,cacheWrite,output}=message.usage;
    return isContextOverflow(message,window)||
      (window>0&&output===0&&cacheWrite>0&&input+cacheRead+cacheWrite>=window*0.99);
  }
  if(message.stopReason!=='error')return false;
  const detail=message.errorMessage??'';
  if(/(?:^|\bHTTP(?:\/[\d.]+)?\s*|\bstatus(?:Code)?[\s"':=]*)429\b|rate[_ -]?limit|too many requests|insufficient_quota|额度不足|限流/i.test(detail))return false;
  return isContextOverflow(message)||/context_length_exceeded|maximum context length exceeded|超出上下文窗口|上下文长度超限/i.test(detail);
}

export function contextLimitDiagnostic(message:AssistantMessage,window:number){
  const input=message.usage.input+message.usage.cacheRead+message.usage.cacheWrite;
  const usage=input>0?'，本次输入 '+input+' token（含缓存）':'';
  return '模型输入超出上下文窗口或请求大小限制（配置窗口 '+window+' token'+usage+'）。请核对请求大小，切换到更大窗口的模型，或允许压缩后再试。';
}
export const isRequestTimeout=(message:string)=>/\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_\w*TIMEOUT|TimeoutError|time(?:d\s*)?out)\b|请求超时|连接超时|响应超时/i.test(message);
