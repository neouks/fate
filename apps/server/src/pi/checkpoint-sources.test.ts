import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {auditCheckpoints,checkpointVerifier} from './checkpoint-sources.js';

function fixture(t:{after:(fn:()=>void)=>void}){
  const dir=mkdtempSync(path.join(tmpdir(),'checkpoint-source-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const manager=SessionManager.create(dir,dir);
  const first=manager.appendMessage({role:'user',content:'request',timestamp:1});
  const tool=manager.appendMessage({role:'toolResult',toolName:'fixture',toolCallId:'id',isError:false,
    content:[{type:'text',text:'长回执'.repeat(24000)+'TAIL-1'}],timestamp:2});
  const keep=manager.appendMessage({role:'user',content:'second request',timestamp:3});
  const file=manager.getSessionFile()!;
  return {manager,first,tool,keep,file,signal:new AbortController().signal};
}

test('links to the full UTF-8 record, chains checkpoints and detects changes outside the model excerpt',async t=>{
  const {manager,first,tool,keep,file,signal}=fixture(t);
  const details=await checkpointVerifier(manager,keep,file,undefined,signal)('one',keep);
  const prev=manager.appendCompaction('one',keep,50000,details);
  const next=manager.appendMessage({role:'user',content:'last',timestamp:4});
  const second=await checkpointVerifier(manager,next,file,undefined,signal)('two',next);
  manager.appendCompaction('two',next,50000,second);
  const audits=await auditCheckpoints(file);
  assert.equal(audits.length,2);
  assert.deepEqual(audits[0]!.archive!.originals.map(s=>s.ref),[first,tool].map(id=>'session:'+id));
  const ref=audits[0]!.archive!.originals[1]!;
  const raw=readFileSync(file);
  assert.ok(JSON.parse(raw.subarray(ref.offset,ref.offset+ref.bytes).toString()).message.content[0].text.endsWith('TAIL-1'));
  assert.equal(audits[1]!.archive!.previous!.ref,'session:'+prev);
  assert.deepEqual(audits[1]!.archive!.originals.map(s=>s.ref),['session:'+keep]);
  for(const [from,to] of [['TAIL-1','TAIL-2'],['"summary":"two"','"summary":"bad"'],['session:'+tool,'session:'+first]] as const){
    writeFileSync(file,raw.toString().replace(from,to));
    await assert.rejects(auditCheckpoints(file),/校验失败/);
  }
  // All recorded bytes and hashes are still correct but the last checkpoint
  // is now detached from its retained tail and previous checkpoint.
  const lines=raw.toString().trimEnd().split('\n');
  lines[lines.length-1]=JSON.stringify({...JSON.parse(lines.at(-1)!),parentId:first});
  writeFileSync(file,lines.join('\n')+'\n');
  await assert.rejects(auditCheckpoints(file),/不在当前会话分支/);
});

test('projected sessions flush before reading the canonical archive and reject missing and foreign sources',async t=>{
  const {manager,keep,file,signal,tool}=fixture(t);
  const canonical=file+'.original';
  const raw=readFileSync(file,'utf8');
  const verify=checkpointVerifier(manager,keep,canonical,async()=>writeFileSync(canonical,raw),signal);
  const details=await verify('ok',keep);
  assert.equal(details.archive.originals[1]!.ref,'session:'+tool);
  const check=checkpointVerifier(manager,keep,canonical,undefined,signal);
  writeFileSync(canonical,raw.split('\n').filter(line=>!line.includes(tool)).join('\n'));
  await assert.rejects(check('ok',keep),/缺少原文/);
  writeFileSync(canonical,raw.replace(manager.getSessionId(),'other-session'));
  await assert.rejects(check('ok',keep),/其他会话/);
  await assert.rejects(check('ok',tool),/原文范围/);
  await assert.rejects(check('  ',keep),/摘要为空/);
  writeFileSync(canonical,raw);
  manager.branch(tool);
  await assert.rejects(check('ok',keep),/分支已变化/);
});
