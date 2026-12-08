import assert from 'node:assert/strict';
import test from 'node:test';
import {validateFactIntegrity,evidenceScopePreview,assertScopedDecisionEvidence} from './fact-integrity.js';
import {recordFactTool} from '../tools/graph.js';
import {runContext} from '../tools/context.js';
import {hasHistoryPlaceholder} from './history-placeholder.js';

const scoped={summary:'当前身份访问被拒绝',evidence:'HTTP 403 Forbidden',observation_type:'negative',
 scope:{tested:'匿名身份 GET /example',not_tested:'其他身份未验证',limitations:'仅限当前请求条件，不能推断接口始终不可访问'}};
test('an unqualified 403 report cannot be saved as a new fact',()=>{
 assert.throws(()=>validateFactIntegrity({evidence:'HTTP 403 Forbidden'}),/observation_type/);
 assert.throws(()=>validateFactIntegrity({...scoped,scope:{tested:'GET /example'}}),/scope/);
 assert.throws(()=>validateFactIntegrity({...scoped,scope:{...scoped.scope,not_tested:' '}}),/scope/);
 assert.throws(()=>validateFactIntegrity({...scoped,scope:{...scoped.scope,limitations:' '}}),/scope/);
 assert.deepEqual(validateFactIntegrity(scoped).scope,scoped.scope);
});
test('all record_fact role schemas require the same scope for single and batch submissions',()=>{
 for(const role of ['worker','mainagent','pentest'] as const){
  const tool=recordFactTool(runContext({} as any,1,10,role));
  const schema=tool.parameters as any;
  for(const key of ['evidence','scope','observation_type']){
   assert.ok(schema.oneOf[0].required.includes(key));assert.ok(schema.properties.facts.items.required.includes(key));
  }
  assert.deepEqual(schema.properties.scope.required,['tested','not_tested','limitations']);
 }
});
test('legacy and truncated scope previews are never semantic verification',()=>{
 const legacy=evidenceScopePreview(undefined,undefined);
 assert.equal(legacy.scope_status,'incomplete');assert.equal(legacy.observation_type,'unknown');assert.equal(legacy.semantic_verified,false);
 const preview=evidenceScopePreview({...scoped.scope,limitations:'条件'.repeat(200)},'negative');
 assert.deepEqual(preview.scope_truncated,['limitations']);assert.equal(preview.requires_evidence_read,true);
 assert.equal(preview.scope_preview.not_tested,'其他身份未验证');
});
test('old compression placeholder envelopes remain rejected after wording upgrades',()=>{
 assert.equal(hasHistoryPlaceholder(JSON.stringify({history_note:'旧工具结果仅保留摘要；按原调用参数或引用、版本和字段重读。分页坐标对应原文。'})),true);
});
test('saved/confirmed inferred or legacy reports cannot close a direction as established evidence',()=>{
 assert.throws(()=>assertScopedDecisionEvidence('fact',{...scoped,observation_type:'inferred'}),/推断或未知/);
 assert.throws(()=>assertScopedDecisionEvidence('fact',{summary:'接口无法访问',evidence:'403'}),/observation_type/);
 assert.doesNotThrow(()=>assertScopedDecisionEvidence('fact',scoped));
 assert.throws(()=>assertScopedDecisionEvidence('finding',{evidence:'403',scope:{tested:'匿名请求'}}),/完整 scope/);
});
