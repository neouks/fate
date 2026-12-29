import assert from 'node:assert/strict';
import test from 'node:test';
import {PLANNER_EVENT_BATCH_MS,plannerWakeupReady,type PlannerWakeup} from './planner-wakeup.js';

test('heartbeats require a real change even on the first tick and with active workers',()=>{
  const opts={now:600_000,running:0,hasControl:false,heartbeatDue:true,hasPendingChanges:false};
  for(const running of [0,1]){
    assert.equal(plannerWakeupReady([],{...opts,running}),false);
    assert.equal(plannerWakeupReady([],{...opts,running,hasPendingChanges:true}),true);
  }
  assert.equal(plannerWakeupReady([],{...opts,heartbeatDue:false,hasPendingChanges:true}),false);
  assert.equal(plannerWakeupReady([],{...opts,heartbeatDue:false,hasControl:true}),true);
});

test('startup and worker settlement wake immediately while asset changes still coalesce',()=>{
  const now=600_000;
  const opts={now,running:1,hasControl:false,heartbeatDue:false};
  const event:PlannerWakeup={id:1,node_id:null,kind:'assets_changed',urgent:false,oldest_at:new Date(now)};
  assert.equal(plannerWakeupReady([event],opts),false);
  assert.equal(plannerWakeupReady([event],{...opts,now:now+PLANNER_EVENT_BATCH_MS}),true);
  assert.equal(plannerWakeupReady([event],{...opts,heartbeatDue:true}),true);
  for(const kind of ['bootstrap','worker_settled']){
    assert.equal(plannerWakeupReady([{...event,kind,urgent:true}],opts),true);
  }
});
