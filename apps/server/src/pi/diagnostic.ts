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
export const isRequestTimeout=(message:string)=>/\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_\w*TIMEOUT|TimeoutError|time(?:d\s*)?out)\b|请求超时|连接超时|响应超时/i.test(message);
