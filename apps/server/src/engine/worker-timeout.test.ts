import assert from 'node:assert/strict';
import test from 'node:test';
import {agentBudgets} from '../agent/roles.js';
import {defaultEngineConfig} from './engine.js';

test('Worker defaults to 40 minutes while configured limits stay effective',()=>{
 const fallback=defaultEngineConfig().workerMaxDurationMs;
 assert.equal(fallback,40*60_000);
 assert.equal(agentBudgets({maxTurns:null,runSeconds:null},{maxTurns:30,maxDurationMs:fallback}).maxDurationMs,fallback);
 assert.equal(agentBudgets({maxTurns:null,runSeconds:900},{maxTurns:30,maxDurationMs:fallback}).maxDurationMs,900_000);
 assert.equal(agentBudgets({maxTurns:null,runSeconds:0},{maxTurns:30,maxDurationMs:fallback}).maxDurationMs,0);
});
