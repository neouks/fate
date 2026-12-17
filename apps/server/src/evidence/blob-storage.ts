import {open} from 'node:fs/promises';
import {promisify} from 'node:util';
import {gzip,gunzip} from 'node:zlib';

const encode=promisify(gzip),decode=promisify(gunzip);
// One gzip member per block. Block size is part of the on-disk format.
export const BLOB_BLOCK=128*1024;
export async function compressBlob(bytes:Buffer){
  if(bytes.length<8192)return;
  const blocks:Buffer[]=[],ends:number[]=[];
  const budget=Math.min(bytes.length-4096,Math.floor(bytes.length*0.875));
  let stored=0;
  for(let pos=0;pos<bytes.length;pos+=BLOB_BLOCK){
    const block=await encode(bytes.subarray(pos,pos+BLOB_BLOCK),{level:3});
    stored+=block.length;
    // Avoid retaining a second full copy of already compressed media.
    if(stored>budget||(pos===0&&stored>=BLOB_BLOCK))return;
    blocks.push(block);ends.push(stored);
  }
  return {blocks,ends};
}

export async function readBlobFile(file:string,total:number,ends:number[]|null,start:number,limit:number){
  if(!Number.isSafeInteger(total)||total<0||!Number.isSafeInteger(start)||start<0||
    !Number.isSafeInteger(limit)||limit<0)throw new Error('无效证据读取范围');
  const stop=Math.min(total,start+limit);
  if(ends && (ends.length!==Math.ceil(total/BLOB_BLOCK)||ends.some((end,i)=>{
    const n=end-(ends[i-1]??0);return !Number.isSafeInteger(n)||n<=0||n>BLOB_BLOCK+1024;
  })))throw new Error('无效证据分块索引');
  const handle=await open(file,'r');
  try{
    const result=Buffer.allocUnsafe(Math.max(0,stop-start));
    if(!result.length)return result;
    const read=async(dest:Buffer,pos:number)=>{
      for(let offset=0;offset<dest.length;){
        const {bytesRead}=await handle.read(dest,offset,dest.length-offset,pos+offset);
        if(!bytesRead)throw new Error('证据文件不完整');
        offset+=bytesRead;
      }
    };
    if(!ends)await read(result,start);
    else for(let i=Math.floor(start/BLOB_BLOCK);i*BLOB_BLOCK<stop;i++){
      const pos=ends[i-1]??0,encoded=Buffer.allocUnsafe(ends[i]!-pos);
      await read(encoded,pos);
      const data=await decode(encoded,{maxOutputLength:BLOB_BLOCK});
      const base=i*BLOB_BLOCK;
      if(data.length!==Math.min(BLOB_BLOCK,total-base))throw new Error('证据分块长度不匹配');
      data.copy(result,Math.max(0,base-start),Math.max(0,start-base),Math.min(data.length,stop-base));
    }
    return result;
  }finally{await handle.close();}
}
