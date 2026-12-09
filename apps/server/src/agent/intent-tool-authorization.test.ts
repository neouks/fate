import assert from 'node:assert/strict';
import test from 'node:test';
import type {Database} from '../db/index.js';
import {normalizeContract} from './intent-contract.js';
import {workerIntentToolRestriction} from './roles.js';
import {assertToolBinding} from './tool-registry.js';
import {applyToolBindings} from './tool-bindings.js';

type GuardContext = Parameters<typeof workerIntentToolRestriction>[1];
const call = (toolName:string,skillDocument=false) => ({toolName,args:{},skillDocument}) as GuardContext;
const executionTools=['bash','http_request','shell_open','fetch_content','mcp__fixture__inspect','custom_fixture'];

test('empty optional tools normalize to the same contract as omission on creation and resume',()=>{
  const omitted=normalizeContract({},'Inspect a local fixture');
  const empty=normalizeContract({allowed_tools:[]},'Inspect a local fixture');
  assert.deepEqual(empty,omitted);
  assert.equal(Object.hasOwn(empty,'allowed_tools'),false);
  const persisted=JSON.parse(JSON.stringify({...omitted,allowed_tools:[]}));
  assert.deepEqual(normalizeContract(persisted,omitted.objective),omitted);
});

test('optional empty list does not deny otherwise authorized execution channels',()=>{
  for(const tool of executionTools){
    assert.equal(workerIntentToolRestriction(undefined,call(tool)),undefined,tool);
    assert.equal(workerIntentToolRestriction([],call(tool)),undefined,tool);
    assert.equal(workerIntentToolRestriction(normalizeContract({allowed_tools:[]},'Fixture').allowed_tools,call(tool)),undefined,tool);
  }
});

test('nonempty intent whitelist remains restrictive even when a tool is platform-authorized',()=>{
  const contract=normalizeContract({allowed_tools:[' http_request ','http_request']},'Fixture');
  assert.deepEqual(contract.allowed_tools,['http_request']);
  assert.equal(workerIntentToolRestriction(contract.allowed_tools,call('http_request')),undefined);
  for(const tool of executionTools.filter(name=>name!=='http_request')){
    const result=workerIntentToolRestriction(contract.allowed_tools,call(tool));
    assert.equal(result?.block,true,tool);
    assert.ok(result?.reason.includes(tool));
    assert.match(result?.reason??'',/意图仅允许：http_request/);
  }
});

test('evidence writeback and bound skill reads retain their existing exemptions',()=>{
  for(const tool of ['context_get','record_fact','report_finding','ask_user'])
    assert.equal(workerIntentToolRestriction(['http_request'],call(tool)),undefined);
  assert.equal(workerIntentToolRestriction(['http_request'],call('read',true)),undefined);
  assert.equal(workerIntentToolRestriction(['http_request'],call('read'))?.block,true);
});

test('malformed tool restrictions never silently become unrestricted',()=>{
  for(const allowed_tools of [null,'bash',{},[''],[' '],[null],[4],Array(51).fill('bash')])
    assert.throws(()=>normalizeContract({allowed_tools},'Fixture'),/allowed_tools/);
});

test('inherited intent tools still honor live disable and role revocation',async()=>{
  let row={key:'bash',enabled:true,agents:['worker']};
  const db={query:async()=>({rows:[row]})} as unknown as Database;
  const check=async()=>{
    // Same authorization order as createTrackedRunner: live binding, then intent.
    await assertToolBinding(db,'worker','bash');
    return workerIntentToolRestriction([],call('bash'));
  };
  assert.equal(await check(),undefined);
  assert.deepEqual(await applyToolBindings(db,'worker',[{name:'bash'}]),[{name:'bash'}]);
  row={...row,enabled:false};
  await assert.rejects(check(),/已禁用或未绑定/);
  assert.deepEqual(await applyToolBindings(db,'worker',[{name:'bash'}]),[]);
  row={...row,enabled:true,agents:['mainagent']};
  await assert.rejects(check(),/已禁用或未绑定/);
  assert.deepEqual(await applyToolBindings(db,'worker',[{name:'bash'}]),[]);
});
