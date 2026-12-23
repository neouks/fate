import test from 'node:test';
import assert from 'node:assert/strict';
import {SettingsManager,shouldCompact} from '@earendil-works/pi-coding-agent';
import {roleContextPolicy} from '../agent/context-policy.js';

test('compaction reserves the effective reply allowance, including reasoning',()=>{
  const policy=roleContextPolicy('worker',128000,'0',32000);
  assert.equal(policy.thresholdTokens,96000);
  assert.equal(policy.compactionSettings?.reserveTokens,32000);
  assert.equal(roleContextPolicy('worker',128000,'72000',32000).thresholdTokens,72000);
  assert.equal(roleContextPolicy('worker',128000,'120000',32000).thresholdTokens,96000);
});

test('automatic budgets preserve PI triggers while bounding the post-summary tail',()=>{
  const native=SettingsManager.inMemory().getCompactionSettings();
  for(const role of ['worker','planner'] as const){
    for(const size of [64000,128000,256000]){
      for(const configured of [undefined,null,'','0']){
        const policy=roleContextPolicy(role,size,configured);
        assert.equal(policy.mode,'working_set');
        assert.equal(policy.budgetSource,'automatic');
        const settings={enabled:true,...policy.compactionSettings};
        assert.equal(settings.reserveTokens,native.reserveTokens);
        assert.ok(settings.keepRecentTokens<=native.keepRecentTokens);
        assert.equal(shouldCompact(policy.thresholdTokens,size,settings),false);
        assert.equal(shouldCompact(policy.thresholdTokens+1,size,settings),true);
      }
    }
  }
});

test('crossing the old 20k boundary never consumes all the space freed by compaction',()=>{
  for(const role of ['worker','planner'] as const){
    for(const [threshold,keep] of [[8192,2048],[20000,5000],[20001,5000],
      [24000,6000],[48000,8192],[96000,12000],[200000,20000]] as const){
      const policy=roleContextPolicy(role,256000,String(threshold));
      assert.equal(policy.thresholdTokens,threshold);
      assert.equal(policy.compactionSettings?.keepRecentTokens,keep);
    }
    assert.equal(roleContextPolicy(role,128000,'0',32000).compactionSettings?.keepRecentTokens,12000);
  }
});

test('custom budgets and small models use PI token settings without an invalid cut point',()=>{
  for(const role of ['worker','planner'] as const){
    for(const [size,configured] of [[32000,'0'],[16000,'0'],[128000,'8192'],[128000,'64000'],[128000,'200000']] as const){
      const policy=roleContextPolicy(role,size,configured);
      assert.equal(policy.mode,'working_set');
      const settings={enabled:true,...policy.compactionSettings};
      assert.ok(settings.keepRecentTokens>0&&settings.keepRecentTokens<policy.thresholdTokens);
      assert.ok(settings.reserveTokens>0&&settings.reserveTokens<size);
      assert.equal(shouldCompact(policy.thresholdTokens+1,size,settings),true);
      if(+configured&&+configured<size)assert.equal(policy.thresholdTokens,+configured);
    }
    assert.throws(()=>roleContextPolicy(role,128000,'200'),/8192/);
  }
});
