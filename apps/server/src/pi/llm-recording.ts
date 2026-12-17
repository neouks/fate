import {LLM_RECORD_BODY_LIMIT,packRecording,withRecordingSlot} from '../db/recording-storage.js';
import type {AssistantMessage,TranscriptContext} from '@earendil-works/pi-ai';
import type {Database} from '../db/index.js';

export const LLM_RECORD_SETTING='llm_record';
export const captureLLMHTTP=Symbol('capture LLM HTTP bodies');
export {LLM_RECORD_BODY_LIMIT};
const sampleLimit=LLM_RECORD_BODY_LIMIT+4096; // Redact credentials crossing the stored byte limit.
type BodyField='request_body'|'response_body'|'raw_request'|'raw_response';

export function redactLLMCredentials(value:string,secrets:readonly string[]){
  let text=value;
  for(const secret of secrets){
    if(!secret)continue;
    text=text.replaceAll(secret,'[redacted]');
    const escaped=JSON.stringify(secret).slice(1,-1);
    if(escaped!==secret)text=text.replaceAll(escaped,'[redacted]');
  }
  return text;
}

/** Describes output without persisting its text, arguments or reasoning. */
export function summarizeResponseShape(message: Pick<AssistantMessage, 'content'>) {
  let textBytes = 0, reasoningBytes = 0, toolCalls = 0, toolArgumentBytes = 0;
  const text: string[] = [];
  for (const block of message.content) {
    if (block.type === 'text') {
      textBytes += Buffer.byteLength(block.text);
      if (textBytes <= 16_384) text.push(block.text);
    } else if (block.type === 'thinking') {
      reasoningBytes += Buffer.byteLength(block.thinking);
    } else if (block.type === 'toolCall') {
      toolCalls++;
      toolArgumentBytes += Buffer.byteLength(JSON.stringify(block.arguments) ?? '');
    }
  }
  let textFormat = textBytes ? 'text' : 'empty';
  if (textBytes && textBytes <= 16_384) {
    try {
      const value: unknown = JSON.parse(text.join(''));
      textFormat = Array.isArray(value) ? 'json_array' : value !== null && typeof value === 'object' ? 'json_object' : 'json_value';
    } catch { /* Visible prose and partial JSON are both text. */ }
  }
  return {text_bytes: textBytes, reasoning_bytes: reasoningBytes, text_format: textFormat, tool_calls: toolCalls, tool_argument_bytes: toolArgumentBytes};
}

class BodySample {
  private buffer=Buffer.alloc(0);
  private bytes=0;
  truncated=false;

  append(chunk:Uint8Array){
    const size=Math.min(chunk.byteLength,sampleLimit-this.bytes);
    if(this.bytes+size>this.buffer.length){
      const next=Buffer.allocUnsafe(Math.min(sampleLimit,Math.max(4096,this.buffer.length*2,this.bytes+size)));
      this.buffer.copy(next,0,0,this.bytes);
      this.buffer=next;
    }
    this.buffer.set(chunk.subarray(0,size),this.bytes);
    this.bytes+=size;
    this.truncated ||= size<chunk.byteLength;
  }

  takeText(){
    const result=this.buffer.toString('utf8',0,this.bytes);
    this.buffer=Buffer.alloc(0);this.bytes=0;
    return result;
  }
}

/** One capture per audited model call. The provider only reads the response once. */
export class LLMRecording {
  private rawRequest='';
  private readonly response=new BodySample();
  private readonly truncated=new Set<BodyField>();
  private status:number|null=null;
  private contentType='';

  constructor(private readonly context:TranscriptContext,private readonly secrets:readonly string[]){}

  private body(field:BodyField,value:string){
    const text=redactLLMCredentials(value,this.secrets).replaceAll('\0','\uFFFD');
    if(Buffer.byteLength(text)<=LLM_RECORD_BODY_LIMIT)return text;
    this.truncated.add(field);
    // Buffer.write never splits a UTF-8 character or copies the unbounded tail.
    const buffer=Buffer.allocUnsafe(LLM_RECORD_BODY_LIMIT);
    return buffer.toString('utf8',0,buffer.write(text,0,'utf8'));
  }

  wrap(fetcher:typeof fetch):typeof fetch{
    return async(input,init)=>{
      const request=input instanceof Request?input:undefined;
      if((init?.method??request?.method)?.toUpperCase()==='POST'){
        // The streaming adapters send a string. The non-stream adapter forwards a Request.
        if(typeof init?.body==='string')this.rawRequest=this.body('raw_request',init.body);
        else if(request?.body)await this.readRequest(request).catch(()=>undefined);
      }
      const response=await fetcher(input,init);
      this.status=response.status;
      this.contentType=response.headers.get('content-type')??'';
      if(!response.body||response.status<200)return response;
      const sample=this.response;
      const body=response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
        transform(chunk,controller){sample.append(chunk);controller.enqueue(chunk);},
      }));
      return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
    };
  }

  private async readRequest(request:Request){
    const reader=request.clone().body!.getReader();
    const sample=new BodySample();
    try{
      while(!sample.truncated){
        const next=await reader.read();
        if(next.done)break;
        sample.append(next.value);
      }
      if(sample.truncated)this.truncated.add('raw_request');
      this.rawRequest=this.body('raw_request',sample.takeText());
    }finally{
      void reader.cancel().catch(()=>undefined);
    }
  }

  async save(db:Database,auditID:number,message:AssistantMessage,meteredUsage?:object){
    const stored=await withRecordingSlot(async()=>{
      const request=this.body('request_body',JSON.stringify({model:message.model,api:message.api,...this.context}));
      const response=this.body('response_body',JSON.stringify({stop_reason:message.stopReason,error:message.errorMessage,
        usage:message.usage,...(meteredUsage ? {metered_usage:meteredUsage} : {}),content:message.content}));
      if(this.response.truncated)this.truncated.add('raw_response');
      const rawResponse=this.body('raw_response',this.response.takeText());
      const bodies={request_body:request,response_body:response,raw_request:this.rawRequest,raw_response:rawResponse};
      this.rawRequest='';
      const pack=await packRecording(bodies).catch(()=>null);
      return pack?{request_body:'',response_body:'',raw_request:'',raw_response:'',pack}:{...bodies,pack:null};
    });
    await db.transaction(async tx=>{
      await tx.query("SET LOCAL statement_timeout='2s'");
      await tx.query(`INSERT INTO llm_recordings(audit_id,request_body,response_body,raw_request,raw_response,http_status,response_content_type,truncated,body_pack)
        SELECT a.id,$2,$3,$4,$5,$6,$7,$8,$9 FROM llm_request_attempts a WHERE a.id=$1 AND
        (a.task_id IS NULL OR EXISTS(SELECT 1 FROM tasks t WHERE t.id=a.task_id AND t.deleted_at IS NULL FOR SHARE))
        ON CONFLICT (audit_id) DO NOTHING`,[auditID,stored.request_body,stored.response_body,stored.raw_request,stored.raw_response,this.status,
        redactLLMCredentials(this.contentType,this.secrets).slice(0,200),[...this.truncated],stored.pack]);
    });
  }
}
