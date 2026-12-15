import test from 'node:test';
import assert from 'node:assert/strict';
import {shouldCompact} from '@earendil-works/pi-coding-agent';
import {roleContextPolicy} from '../agent/context-policy.js';

test('PI uses the higher automatic thresholds while respecting explicit budgets and small windows',()=>{
  for(const [role,threshold,custom] of [['worker',72000,64000],['planner',104000,96000]] as const){
    for(const configured of [undefined,null,'','0']){
      const policy=roleContextPolicy(role,128000,configured);
      assert.equal(policy.mode,'working_set');
      assert.equal(policy.budgetSource,'automatic');
      const settings={enabled:true,...policy.compactionSettings};
      assert.equal(shouldCompact(threshold,128000,settings),false);
      assert.equal(shouldCompact(threshold+1,128000,settings),true);
    }
    const fixed=roleContextPolicy(role,128000,String(custom));
    assert.equal(fixed.budgetSource,'configured');
    assert.equal(fixed.thresholdTokens,custom);
    assert.equal(roleContextPolicy(role,32000).thresholdTokens,24000);
    assert.equal(roleContextPolicy(role,128000,'200000').thresholdTokens,111616);
  }
});
