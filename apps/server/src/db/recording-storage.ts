import {createHash} from 'node:crypto';
import {promisify} from 'node:util';
import {brotliCompress,brotliDecompress,constants} from 'node:zlib';

const compress=promisify(brotliCompress),decompress=promisify(brotliDecompress);
export const LLM_RECORD_BODY_LIMIT=2*1024*1024;
const fields=['request_body','raw_request','response_body','raw_response'] as const;
export type RecordingBodies=Record<typeof fields[number],string>;
const magic=Buffer.from('FBR1');
const headerBytes=magic.length+4*fields.length;
const checksumBytes=32;

// Limit native encoder workspaces and transient serialization buffers across
// concurrent calls. No database connection is held while waiting or encoding.
let available=2;
const waiters:Array<()=>void>=[];
export async function withRecordingSlot<T>(work:()=>Promise<T>):Promise<T>{
  if(available>0)available--;
  else await new Promise<void>(resolve=>waiters.push(resolve));
  try{return await work();}
  finally{const next=waiters.shift();if(next)next();else available++;}
}

// A single window lets Brotli reuse content across the normalized and wire
// representations. Length-prefixed UTF-8 avoids another JSON escaping pass.
export async function packRecording(row:RecordingBodies):Promise<Buffer|null>{
  const lengths=fields.map(key=>Buffer.byteLength(row[key]));
  const size=lengths.reduce((a,b)=>a+b,0);
  if(size<4096||lengths.some(n=>n>LLM_RECORD_BODY_LIMIT))return null;
  const raw=Buffer.allocUnsafe(headerBytes+size);
  magic.copy(raw);
  let offset=headerBytes;
  for(const [i,key] of fields.entries()){
    raw.writeUInt32BE(lengths[i]!,magic.length+4*i);
    offset+=raw.write(row[key],offset,'utf8');
  }
  const packed=await compress(raw,{params:{
    [constants.BROTLI_PARAM_QUALITY]:4,
    [constants.BROTLI_PARAM_SIZE_HINT]:raw.length,
    [constants.BROTLI_PARAM_LGWIN]:Math.min(22,Math.ceil(Math.log2(raw.length))),
  }});
  if(packed.length+checksumBytes>=size*0.9)return null;
  return Buffer.concat([createHash('sha256').update(raw).digest(),packed]);
}

export async function unpackRecording(packed:Buffer):Promise<RecordingBodies>{
  const raw=await decompress(packed.subarray(checksumBytes),{maxOutputLength:headerBytes+fields.length*LLM_RECORD_BODY_LIMIT});
  if(raw.length<headerBytes||!raw.subarray(0,magic.length).equals(magic)||
     !createHash('sha256').update(raw).digest().equals(packed.subarray(0,checksumBytes)))
    throw new Error('模型录制校验失败');
  let offset=headerBytes;
  const bodies={} as RecordingBodies;
  for(const [i,key] of fields.entries()){
    const n=raw.readUInt32BE(magic.length+4*i);
    if(n>LLM_RECORD_BODY_LIMIT||offset+n>raw.length)throw new Error('模型录制字段长度无效');
    bodies[key]=raw.toString('utf8',offset,offset+n);
    offset+=n;
  }
  if(offset!==raw.length)throw new Error('模型录制长度无效');
  return bodies;
}

// Legacy rows, including those from local read-only snapshots, have no pack.
export async function restoreRecording(row:Record<string,unknown>){
  const packed=row.body_pack;
  if(Buffer.isBuffer(packed))Object.assign(row,await withRecordingSlot(()=>unpackRecording(packed)));
  delete row.body_pack;
}
