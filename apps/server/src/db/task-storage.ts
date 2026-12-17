import {lstat,opendir,readdir} from 'node:fs/promises';
import path from 'node:path';
import type {Database} from './index.js';

export interface TaskStorage {
  total_bytes:number;
  recording_bytes:number;
  database_bytes:number;
  evidence_bytes:number;
  file_bytes:number;
  partial:boolean;
}

// Size individual stored columns. Measuring composite rows or converting them
// to JSON can fetch and decompress gigabytes of external TOAST values.
const sizes=(fields:string)=>fields.split(' ').map(field=>'COALESCE(pg_column_size('+field+'),0)::bigint').join('+');
const payload=(table:string,fields:string,owner='task_id')=>
  `SELECT t.id, sum(${sizes(fields)}) bytes FROM selected t JOIN ${table} x
    ON x.${owner}=t.${owner==='task_id'?'id':'exploration_id'} GROUP BY t.id`;

const storageSQL=`WITH selected AS (
  SELECT id,exploration_id FROM tasks WHERE id=ANY($1::bigint[]) AND deleted_at IS NULL AND archived_at IS NULL
), recordings AS (
  SELECT a.task_id,sum(COALESCE(pg_column_size(r.body_pack),${sizes('r.request_body r.response_body r.raw_request r.raw_response')})) bytes
  FROM selected t JOIN llm_request_attempts a ON a.task_id=t.id JOIN llm_recordings r ON r.audit_id=a.id
  GROUP BY a.task_id
), payloads AS (
  SELECT t.id, ${sizes('x.name x.description x.goal')} bytes FROM selected t JOIN tasks x ON x.id=t.id
  UNION ALL ${payload('activity','x.summary x.detail x.metadata x.worker x.tool x.tool_use_id','exploration_id')}
  UNION ALL ${payload('exploration_nodes','x.payload x.blocked_reason','exploration_id')}
  UNION ALL ${payload('planner_history_entries','x.metadata x.content x.runtime_meta x.receipt_meta','exploration_id')}
  UNION ALL ${payload('planner_history_parts','x.folded x.expansions','exploration_id')}
  UNION ALL ${payload('planner_host_state','x.data x.need_data','exploration_id')}
  UNION ALL ${payload('llm_request_attempts','x.usage x.error x.model')}
  UNION ALL ${payload('llm_usage_ledger','x.usage x.model x.scope_key x.request_id')}
  UNION ALL ${payload('findings','x.name x.summary x.evidence x.report x.report_sections x.reproduction')}
  UNION ALL ${payload('worker_operations','x.result x.tool_name x.tool_call_id')}
  UNION ALL ${payload('tool_output_artifacts','x.body')}
  UNION ALL ${payload('runtime_role_configs','x.configured x.effective')}
  UNION ALL ${payload('traffic_evidence_snapshots','x.url x.req_head x.resp_head x.req_hash x.resp_hash')}
  UNION ALL ${payload('traffic_exchanges','x.id x.host')}
  UNION ALL SELECT t.id,sum(${sizes('e.runtime_meta e.entry_id e.parent_id e.raw_hash')})
    FROM selected t JOIN agent_session_sources s ON s.task_id=t.id
    JOIN agent_session_entries e USING(session_key) GROUP BY t.id
), refs AS (
  -- One copy per task even if a blob is used in many exchanges and attachments.
  SELECT t.id,h.hash FROM selected t JOIN traffic_evidence_snapshots s ON s.task_id=t.id
    CROSS JOIN LATERAL (VALUES(s.req_hash),(s.resp_hash)) h(hash)
  UNION SELECT t.id,a.sha256 FROM selected t JOIN chat_artifacts a ON a.task_id=t.id
  UNION SELECT t.id,i.blob_hash FROM selected t JOIN findings f ON f.task_id=t.id
    JOIN finding_step_images i ON i.finding_id=f.id
), evidence AS (
  SELECT r.id,sum(COALESCE(b.gzip_ends[cardinality(b.gzip_ends)],b.size,pg_column_size(b.bytes),0)) bytes FROM refs r
    JOIN evidence_blobs b ON b.hash=r.hash GROUP BY r.id
)
SELECT t.id,t.exploration_id,COALESCE(r.bytes,0) recording_bytes,COALESCE(p.bytes,0) database_bytes,
  COALESCE(e.bytes,0) evidence_bytes,
  COALESCE((SELECT sum(a.size) FROM chat_artifacts a WHERE a.task_id=t.id),0) attachment_bytes
FROM selected t LEFT JOIN recordings r ON r.task_id=t.id
LEFT JOIN (SELECT id,sum(bytes) bytes FROM payloads GROUP BY id) p ON p.id=t.id
LEFT JOIN evidence e ON e.id=t.id`;

function missing(error:unknown){return (error as NodeJS.ErrnoException).code==='ENOENT';}

// Files are counted by length, without reading contents or following links.
// An absent directory is normal for a new task. Other I/O failures are visible.
async function files(root:string,sessionNames?:string[]){
  let bytes=0,partial=false;
  const visit=async(file:string)=>{
    try{
      const stat=await lstat(file);
      if(stat.isFile())bytes+=stat.size;
      else if(stat.isDirectory())dirs.push(file);
    }catch(error){if(!missing(error))partial=true;}
  };
  const dirs:string[]=[];
  if(sessionNames){
    for(const name of sessionNames)await visit(path.join(root,name));
  }else await visit(root);
  while(dirs.length){
    const dir=dirs.pop()!;
    try{
      const entries=await opendir(dir);
      let batch:Promise<void>[]=[];
      for await(const item of entries){
        if(item.isSymbolicLink())continue;
        const file=path.join(dir,item.name);
        if(item.isDirectory())dirs.push(file);
        else if(item.isFile())batch.push(visit(file));
        if(batch.length>=16){await Promise.all(batch);batch=[];}
      }
      await Promise.all(batch);
    }catch(error){if(!missing(error))partial=true;}
  }
  return {bytes,partial};
}

type Owner={id:string;exploration_id:string};
async function measureFiles(dataDir:string,rows:Owner[]){
  const result=new Map<number,{bytes:number;partial:boolean}>();
  const sessions=path.join(dataDir,'sessions'),tasks=path.join(dataDir,'tasks');
  const names=new Map<number,string[]>();
  let partial=false,workspace=true;
  try{
    if(!(await lstat(sessions)).isDirectory())partial=true;
    else for(const name of await readdir(sessions)){
      const match=/^exp([1-9]\d*)-(?:main(?:-\d+)?|planner|worker-i\d+)\.jsonl$/.exec(name);
      if(!match)continue;
      const exp=Number(match[1]);
      if(!names.has(exp))names.set(exp,[]);
      names.get(exp)!.push(name);
    }
  }catch(error){if(!missing(error))partial=true;}
  try{workspace=(await lstat(tasks)).isDirectory();if(!workspace)partial=true;}
  catch(error){workspace=false;if(!missing(error))partial=true;}
  // Keep concurrent directory walks bounded even on the largest list page.
  let next=0;
  async function walk(){
    while(next<rows.length){
      const row=rows[next++]!,id=Number(row.id);
      const logs=await files(sessions,names.get(Number(row.exploration_id))??[]);
      const work=workspace?await files(path.join(tasks,String(id))):{bytes:0,partial:false};
      result.set(id,{bytes:work.bytes+logs.bytes,partial:partial||work.partial||logs.partial});
    }
  }
  await Promise.all([walk(),walk()]);
  return result;
}

async function measureTaskStorage(db:Database,dataDir:string,tasks:Owner[]){
  const [{rows},files]=await Promise.all([
    db.query(storageSQL,[tasks.map(task=>task.id)]),
    measureFiles(dataDir,tasks),
  ]);
  const result=new Map<number,TaskStorage>();
  for(const row of rows){
    const id=Number(row.id),local=files.get(id)!;
    // Uploads have a workspace-independent artifact copy and a deduplicated blob.
    const file_bytes=local.bytes+Number(row.attachment_bytes);
    const recording_bytes=Number(row.recording_bytes),database_bytes=Number(row.database_bytes),evidence_bytes=Number(row.evidence_bytes);
    result.set(id,{recording_bytes,database_bytes,evidence_bytes,file_bytes,
      total_bytes:recording_bytes+database_bytes+evidence_bytes+file_bytes,partial:local.partial});
  }
  return result;
}

// Per server instance. Overlapping pages share in-flight measurements; repeated
// list refreshes never walk every workspace or rescan the database each time.
export function taskStorageReader(db:Database,dataDir:string){
  const cache=new Map<number,{until:number;value:Promise<TaskStorage|undefined>}>();
  return async(ids:number[])=>{
    // Recheck scope even on a cache hit, including recently archived/deleted tasks.
    const {rows}=await db.query<Owner>(`SELECT id,exploration_id FROM tasks WHERE id=ANY($1::bigint[])
      AND deleted_at IS NULL AND archived_at IS NULL`,[ids]);
    const now=Date.now();
    for(const [id,entry] of cache)if(entry.until<=now)cache.delete(id);
    const pending=rows.filter(row=>!cache.has(Number(row.id)));
    if(pending.length){
      const batch=measureTaskStorage(db,dataDir,pending);
      for(const task of pending){
        const id=Number(task.id);
        const entry={until:Infinity,value:batch.then(rows=>rows.get(id))};
        cache.set(id,entry);
        entry.value.then(()=>{entry.until=Date.now()+45_000;},()=>cache.delete(id));
      }
    }
    const entries=await Promise.all(rows.map(async row=>[row.id,await cache.get(Number(row.id))!.value] as const));
    return Object.fromEntries(entries.filter(([,value])=>value!==undefined));
  };
}
