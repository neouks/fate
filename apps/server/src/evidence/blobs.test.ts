import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {Database} from '../db/index.js';
import {configureEvidenceStore,putBlob,readBlob,readBlobRange} from './blobs.js';

test('evidence paths are portable and previously stored Windows paths remain readable',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'fate-blobs-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const bytes=Buffer.from('portable evidence');
 const hash=createHash('sha256').update(bytes).digest('hex');
 const row:{file_path?:string;size?:number}={};
 const pool={};
 const db={pool,query:async(sql:string,params:unknown[]=[])=>{
  if(sql.includes('INSERT INTO evidence_blobs')){row.file_path=params[1] as string;row.size=params[2] as number;return {rows:[],rowCount:1};}
  if(sql.includes('SELECT bytes,file_path'))return {rows:[{bytes:null,file_path:row.file_path}],rowCount:1};
  if(sql.includes('SELECT file_path,COALESCE'))return {rows:[{file_path:row.file_path,total:row.size,part:null}],rowCount:1};
  return {rows:[],rowCount:1};
 },transaction:async(fn:(tx:unknown)=>Promise<unknown>)=>fn(db)} as unknown as Database;
 configureEvidenceStore(db,root);
 assert.equal(await putBlob(db,bytes),hash);
 assert.equal(row.file_path,`${hash.slice(0,2)}/${hash}`);
 for(const separator of ['/', '\\']){
  row.file_path=`${hash.slice(0,2)}${separator}${hash}`;
  assert.deepEqual(await readBlob(db,hash),bytes);
  assert.deepEqual((await readBlobRange(db,hash,3,5)).bytes,bytes.subarray(3,8));
 }
 row.file_path=`../${hash}`;
 await assert.rejects(readBlob(db,hash),/无效证据路径/);
 await assert.rejects(readBlobRange(db,hash,0,5),/无效证据路径/);
});
