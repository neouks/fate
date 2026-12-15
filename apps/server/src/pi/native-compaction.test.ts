import test from 'node:test';
import assert from 'node:assert/strict';
import {shouldCompact,type SessionEntry} from '@earendil-works/pi-coding-agent';
import {roleContextPolicy} from '../agent/context-policy.js';
import type {AgentRunnerOptions} from './runner.js';
import {reuseWarmContext} from './native-compaction.js';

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

test('automatic compaction avoids rebuilding a freshly warmed prefix with bounded headroom',()=>{
  const route={provider:'fixture',id:'model',contextWindow:128000,maxTokens:8192,flashPricing:false};
  const opts={contextPolicy:roleContextPolicy('worker',128000),modelPolicy:{cacheEconomyModel:()=>route}} as AgentRunnerOptions;
  const checkpoint={type:'compaction'} as SessionEntry;
  const turn=(total:number,hit:number,provider=route.provider)=>({type:'message',message:{
    role:'assistant',model:route.id,provider,stopReason:'toolUse',usage:{input:total-hit,cacheRead:hit,cacheWrite:0},
  }} as SessionEntry);
  const cold=turn(60033,24192),warm=turn(72269,68032);
  const entries=[checkpoint,cold,warm];
  const reuse=(history=entries,tokens=73270,window=128000,remaining=5)=>reuseWarmContext(opts,history,tokens,window,remaining);
  assert.equal(reuse(),true);
  assert.equal(reuse([checkpoint,cold]),false);
  assert.equal(reuse([checkpoint,cold,warm,warm]),false);
  assert.equal(reuse([warm]),false);
  assert.equal(reuse([checkpoint,turn(64000,62000,'previous'),warm]),false);
  assert.equal(reuse([checkpoint,warm,{type:'context_edit'} as SessionEntry]),false);
  assert.equal(reuse(entries,76800),false);
  assert.equal(reuse(entries,73270,96000),false);
  assert.equal(reuse(entries,73270,128000,0),false);
  route.maxTokens=65536;
  assert.equal(reuse(),false);
  route.maxTokens=8192;
  opts.contextPolicy=roleContextPolicy('worker',128000,'72000');
  assert.equal(reuse(),false);
});
