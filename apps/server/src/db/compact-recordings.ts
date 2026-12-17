import type {Database} from './index.js';
import {packRecording,unpackRecording,type RecordingBodies} from './recording-storage.js';

/** Explicit operator maintenance only. No startup rewrites or long transactions.
 * Compare with PostgreSQL's actual stored column sizes, including old TOAST
 * compression. A concurrent delete/update wins, never resurrect a recording. */
export async function compactRecordings(db:Database,opts:{taskID:number;after:number;limit:number;apply:boolean}){
  if(!Number.isSafeInteger(opts.taskID)||opts.taskID<1||!Number.isSafeInteger(opts.after)||opts.after<0||
     !Number.isSafeInteger(opts.limit)||opts.limit<1||opts.limit>1000)throw new Error('请指定有效的任务编号、起始位置和每批条数（1–1000）');
  const migrated=(await db.query(`SELECT 1 FROM pg_attribute WHERE attrelid='llm_recordings'::regclass AND attname='body_pack' AND NOT attisdropped`)).rowCount;
  if(opts.apply&&!migrated)throw new Error('请先部署支持压缩录制的服务端');
  const {rows}=await db.query(`SELECT a.id FROM llm_request_attempts a JOIN llm_recordings r ON r.audit_id=a.id
    WHERE a.task_id=$1 AND a.id>$2 ${migrated?'AND r.body_pack IS NULL':''} ORDER BY a.id LIMIT $3`,[opts.taskID,opts.after,opts.limit]);
  const result={task:opts.taskID,dry_run:!opts.apply,scanned:0,eligible:0,updated:0,saved_body_bytes:0,last_id:opts.after};
  for(const {id} of rows){
    result.last_id=Number(id);
    const row=(await db.query<RecordingBodies & {version:string;stored:number}>(`SELECT r.xmin::text AS version,
      request_body,response_body,raw_request,raw_response,
      pg_column_size(request_body)+pg_column_size(response_body)+pg_column_size(raw_request)+pg_column_size(raw_response) stored
      FROM llm_recordings r JOIN llm_request_attempts a ON a.id=r.audit_id
      WHERE r.audit_id=$1 AND a.task_id=$2 ${migrated?'AND r.body_pack IS NULL':''}`,[id,opts.taskID])).rows[0];
    if(!row)continue;
    result.scanned++;
    const packed=await packRecording(row);
    if(!packed||packed.length+32>=row.stored)continue;
    const decoded=await unpackRecording(packed);
    for(const key of Object.keys(decoded) as (keyof RecordingBodies)[]){
      if(decoded[key]!==row[key])throw new Error('录制校验失败，已中止');
    }
    result.eligible++;
    if(opts.apply){
      const changed=await db.query(`UPDATE llm_recordings r SET body_pack=$3,request_body='',response_body='',raw_request='',raw_response=''
        FROM llm_request_attempts a WHERE r.audit_id=$1 AND r.xmin::text=$2 AND r.body_pack IS NULL
        AND a.id=r.audit_id AND a.task_id=$4`,[id,row.version,packed,opts.taskID]);
      if(!changed.rowCount)continue;
      result.updated++;
    }
    result.saved_body_bytes+=row.stored-packed.length;
  }
  return result;
}
