import test from 'node:test';
import assert from 'node:assert/strict';
import {autoTargetScope,parseAutoScenario,parseReportSeverities,scenarioInstructions} from './task-scenario.js';
import {toolIdentity} from './tool-registry.js';

test('automatic scenes keep reporting selection and completion distinct from manual goals',()=>{
  assert.equal(parseAutoScenario('manual'),null);
  assert.equal(parseAutoScenario('breadth'),'breadth');
  assert.throws(()=>parseAutoScenario('other'),/无效/);
  assert.deepEqual(parseReportSeverities(['critical','high','critical']),['critical','high']);
  assert.throws(()=>parseReportSeverities([]),/至少/);
  assert.deepEqual(autoTargetScope('https://example.invalid/path'),{kind:'subdomain',value:'example.invalid'});
  assert.deepEqual(autoTargetScope('192.0.2.1'),{kind:'ip',value:'192.0.2.1'});
  assert.throws(()=>autoTargetScope('file:///etc/passwd'),/地址/);
  assert.equal(toolIdentity('complete_auto_task').implementation_status,'active');
  for(const mode of ['breadth','depth','default'] as const){
    const prompt=scenarioInstructions(mode,['critical','medium']);
    assert.match(prompt,/complete_auto_task/);
    assert.match(prompt,/critical、medium/);
    assert.match(prompt,/不要创建或证明用户目标/);
  }
});
