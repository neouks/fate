import type {Database} from '../db/index.js';
import {authorizedEvidenceIDs} from './authorization.js';
import {packetMetadata} from './packets.js';

/** Dashboard preview: keyset-read metadata, never the whole inbox or bodies. */
export async function recentTraffic(db:Database,limit=50){
 const items:Record<string,unknown>[]=[];
 let cursor:{time:string;id:string}|undefined;
 while(items.length<limit){
  const rows=(await db.query(`SELECT s.id,s.captured_at,s.captured_at AS ts,e.host,s.method,s.url,s.status,
   s.content_type,s.resp_len,s.task_id,s.intent_id,e.truncated,s.capture_source,s.request_state,s.response_state,s.req_len
   FROM traffic_evidence_snapshots s JOIN traffic_exchanges e ON e.id=s.id
   JOIN tasks t ON t.id=s.task_id AND t.deleted_at IS NULL
   ${cursor?'WHERE (s.captured_at,s.id)<($1::bigint,$2::text)':''}
   ORDER BY s.captured_at DESC,s.id DESC LIMIT 100`,cursor?[cursor.time,cursor.id]:[])).rows;
  if(!rows.length)break;
  const allowed=new Set(await authorizedEvidenceIDs(db,rows as never[]));
  for(const row of rows){
   if(allowed.has(String(row.id))){const {captured_at,...value}=row;
    items.push({...value,ts:new Date(Number(row.ts)).toISOString(),resp_len:Number(row.resp_len),capture:packetMetadata(row)});
   }
   if(items.length===limit)break;
  }
  if(rows.length<100)break;
  const last=rows.at(-1)!;cursor={time:String(last.captured_at),id:String(last.id)};
 }
 return {exchanges:items};
}
