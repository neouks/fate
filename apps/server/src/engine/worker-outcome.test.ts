import assert from 'node:assert/strict';
import test from 'node:test';
import type {Database} from '../db/index.js';
import type {Node} from '../db/exploration.js';
import {diagnosticText} from '../pi/diagnostic.js';
import {failureReason,workerStopIsError,workerStopReceipt} from './worker-outcome.js';

test('classify worker stops by stage, separately from normal lifecycle decisions',()=>{
  for(const [detail,reason] of [
    ['HTTP 429 insufficient_quota','model_quota'],['余额不足','model_quota'],
    ['Worker 模型配置不可用','model_config'],['invalid_api_key','model_auth'],
    ['HTTP 429 Too many requests','model_rate_limit'],['模型响应达到输出上限，返回内容可能不完整','model_output_limit'],
    ['模型输入超出上下文窗口或请求大小限制。Please reduce the output token limit','model_context_limit'],
    ['maximum context length exceeded','model_context_limit'],['ETIMEDOUT','model_timeout'],
    ['ECONNRESET','model_connection_error'],['EPERM: open','host_error'],['用量保存暂不可用：失败','usage_storage_error'],
    ['会话压缩失败：摘要模型请求失败。timed out','compaction_timeout'],
    ['会话压缩失败：摘要单次请求超过 120 秒','compaction_timeout'],
    ['摘要未完整生成（达到 16384 token 输出上限）','compaction_output_limit'],
    ['会话压缩失败：摘要正文超过 4096 token 检查点预算','compaction_size_limit'],
    ['会话压缩失败：模型请求预算已用尽','compaction_budget'],
  ] as const){
    assert.equal(failureReason(detail),reason,detail);
    assert.equal(workerStopIsError(reason),true,detail);
  }
  assert.equal(failureReason('未知故障','host'),'host_error');
  assert.equal(failureReason('未知故障','model'),'model_error');
  assert.ok(workerStopIsError('basis_changed'));
  assert.ok(workerStopIsError('basis_unavailable'));
  for(const r of ['completed','partial','task_paused','user_cancelled','task_timeout','turn_limit'] as const)
    assert.equal(workerStopIsError(r),false);
});

test('stop receipt carries specific evidence change and redacted bounded detail separately from prose',async()=>{
  const db={query:async()=>({rows:[]})} as unknown as Database;
  const node={id:1,payload:{contract:{basis:[{node_id:42}]}}} as unknown as Node;
  const receipt=await workerStopReceipt(db,1,node,'basis_changed','turn','依据 #42 已变化（v1 → v2）',[]);
  assert.match(receipt.diagnostic.title,/版本已变化/);
  assert.match(receipt.diagnostic.detail!,/#42.*v1 → v2/);
  assert.match(receipt.diagnostic.advice!,/核对/);
  const invalid=await workerStopReceipt(db,1,node,'tool_arguments_exhausted','turn','record_fact 参数纠正未通过',[]);
  assert.ok(workerStopIsError(invalid.reason));
  assert.match(invalid.diagnostic.title,/参数纠正/);
  assert.doesNotMatch(invalid.summary,/连续失败/);
  const request=await workerStopReceipt(db,1,node,'compaction_error','turn','会话压缩失败：摘要模型请求失败。HTTP 402',[]);
  assert.match(request.diagnostic.title,/会话压缩失败.*余额/);
  const text=diagnosticText('Bearer hidden1 https://user:hidden2@local/?api_key=hidden3&token=hidden4 {"password":"hidden5"} sk-hidden6 '+'a'.repeat(3000));
  assert.doesNotMatch(text,/hidden/);
  assert.equal(text.length,2000);
});

test('a token budget stop shows the prior interrupted request in diagnostics',async()=>{
  let blocker:{audit_id:string;cause:string;error:string}|undefined={audit_id:'42',cause:'executor_expired',error:'Bearer private-token'};
  const db={query:async(sql:string,args:unknown[])=>{
    if(sql.startsWith('SELECT id FROM tasks'))return {rows:[{id:'2'}]};
    if(sql.includes('blocker AS')){assert.deepEqual(args,[2,'turn']);return {rows:blocker?[blocker]:[]};}
    return {rows:[]};
  }} as unknown as Database;
  const node={id:1,payload:{}} as unknown as Node;
  const receipt=await workerStopReceipt(db,1,node,'token_usage_unknown','turn',
    'Worker 单次执行 token 用量待核对：先前请求尚未结算或缺少完整用量',[]);
  assert.match(receipt.diagnostic.detail!,/#42.*租约已过期/);
  assert.doesNotMatch(receipt.diagnostic.detail!,/private-token/);
  assert.equal(receipt.reason,'token_usage_unknown');
  blocker=undefined;
  const settled=await workerStopReceipt(db,1,node,'token_usage_unknown','turn',
    'Worker 单次执行 token 用量待核对：先前请求尚未结算或缺少完整用量',[]);
  assert.match(settled.diagnostic.detail!,/停止时.*生成诊断时/);
});
