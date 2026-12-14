import {readBlob} from '../evidence/blobs.js';
import {assertCommandGate} from '../safety/command-gate.js';
import {domainTool} from './define.js';
import type {ToolRunContext} from './context.js';
import {evidenceRequest,HTTP_REQUEST_SCHEMA,type EvidenceRequestInput} from '../evidence/http.js';
import {utf16Page} from '../unicode.js';
export function httpRequestTool(ctx:ToolRunContext){return domainTool<EvidenceRequestInput>({
 transactional:false, name:'http_request',description:'执行 HTTP 请求并保存证据，返回 traffic_id。默认跟随重定向；follow_redirects=false 仅读首跳。失败保留已保存流量引用及失败跳次，不能据此认定原目标不可达。8 MiB 正文上限，超限明确标记。',
 parameters:HTTP_REQUEST_SCHEMA,
 run:async(args,c)=>evidenceRequest(c,args,c.signal?AbortSignal.any([c.signal,AbortSignal.timeout(60000)]):AbortSignal.timeout(60000),
   input=>assertCommandGate(c.db,c,{toolName:'http_request',toolCallId:c.toolCallID??'http-request',args:input,signal:c.signal})),
},ctx);}
export function readAttachmentTool(ctx:ToolRunContext){return domainTool<{path:string;offset?:number}>({
 name:'read_attachment',description:'按 UTF-16 偏移分页读取本任务附件正文，offset 使用返回的 next_offset。只允许平台登记的附件引用，不能访问任意本地路径。',readOnly:true,
 parameters:{type:'object',properties:{path:{type:'string'},offset:{type:'integer',minimum:0}},required:['path']},
 async run(args,c){const r=await c.db.query(`SELECT a.sha256 FROM chat_artifacts a WHERE a.path=$1 AND ${c.conversationID?'a.conversation_id':'a.task_id'}=$2`,[args.path,c.conversationID??c.taskID]);if(!r.rowCount)throw new Error('附件不存在或不属于本任务');const bytes=await readBlob(c.db,String(r.rows[0]!.sha256));if(bytes.includes(0))throw new Error('二进制附件需要由相应解析器处理');return {...utf16Page(bytes.toString('utf8'),args.offset??0,2000),offset_unit:'utf16'};}
},ctx);}
