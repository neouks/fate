/** Read-only historical payload review. Prints sizes only, never task content or credentials.
 * FATE_CONFIG=... tsx scripts/review-cache-layout.mts 26
 * This is a request projection comparison, NOT a measured cache-hit improvement. */
import pg from 'pg';
import {postgresDSN} from '../src/config/index.js';
import {boundarySnapshot} from '../src/pi/boundary-snapshot.js';
import type {ContextEvent} from '@earendil-works/pi-coding-agent';

const taskID=Number(process.argv[2]);
if(!Number.isSafeInteger(taskID)||taskID<=0)throw new Error('Provide a positive task ID');
function jsonAfter(text:string,heading:string){
 const headingAt=text.indexOf(heading);if(headingAt<0)return;
 const start=text.indexOf('{',headingAt+heading.length);if(start<0)return;
 let depth=0,quoted=false,escaped=false;
 for(let i=start;i<text.length;i++){
  const ch=text[i];
  if(quoted){if(escaped)escaped=false;else if(ch==='\\')escaped=true;else if(ch==='"')quoted=false;continue;}
  if(ch==='"')quoted=true;
  else if(ch==='{'||ch==='[')depth++;
  else if(ch==='}'||ch===']')if(--depth===0)return {start,end:i+1,value:JSON.parse(text.slice(start,i+1))};
 }
}
const c=new pg.Client({connectionString:postgresDSN().dsn,options:'-c default_transaction_read_only=on -c statement_timeout=20000'});
await c.connect();
try{
 const rows=(await c.query(`SELECT l.audit_id,r.raw_request FROM llm_usage_ledger l
  JOIN llm_recordings r ON r.audit_id=l.audit_id WHERE l.task_id=$1 AND l.role='planner'
  AND l.purpose='conversation' ORDER BY l.audit_id`,[taskID])).rows;
 let oldBytes=0,newBytes=0,snapshots=0,deltas=0,baselines=0,unparsed=0;
 for(const row of rows){
  const body=JSON.parse(row.raw_request);const messages:ContextEvent['messages']=[];
  for(const message of body.messages??[]){
   const text=typeof message.content==='string'?message.content:(message.content??[]).filter((b:{type:string})=>b.type==='text').map((b:{text:string})=>b.text).join('\n');
   if(!text.includes('【宿主状态更新】'))continue;
   const current=jsonAfter(text,'【宿主当前状态，优先于历史摘要】'),index=jsonAfter(text,'【证据与方向索引】');
   if(!current||!index){unparsed++;continue;}
   // Every surrounding text segment is retained; only JSON field changes are encoded.
   const state=JSON.stringify({current:current.value,evidence_index:index.value,
    prefix:text.slice(0,current.start),between:text.slice(current.end,index.start),suffix:text.slice(index.end)});
   oldBytes+=Buffer.byteLength(text);snapshots++;
   const draft=boundarySnapshot(messages,state);
   if(!draft)continue;
   newBytes+=Buffer.byteLength(String(draft.content));
   if((draft.details as {kind?:string}).kind==='delta')deltas++;else baselines++;
   messages.push({role:'custom',customType:draft.customType,content:draft.content,details:draft.details,display:false,timestamp:0});
  }
 }
 console.log(JSON.stringify({task_id:taskID,mode:'offline_recorded_payload_projection',requests:rows.length,
  snapshots,unparsed,baselines,deltas,original_boundary_utf8_bytes:oldBytes,projected_boundary_utf8_bytes:newBytes,
  boundary_byte_reduction:oldBytes?1-newBytes/oldBytes:null,
  measured_token_savings:null,measured_cache_hit_rate:null},null,2));
}finally{await c.end();}
