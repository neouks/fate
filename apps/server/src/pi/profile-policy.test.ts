import assert from 'node:assert/strict';
import test from 'node:test';
import {profilePolicy} from './profile-policy.js';
import {outputLimitDiagnostic} from './diagnostic.js';

test('automatic reasoning output leaves room for an answer while explicit limits win',()=>{
  const profile={model:'deepseek-v4.1-flash',contextWindowK:0,maxTokens:0};
  assert.equal(profilePolicy(profile).outputLimit,32000);
  assert.equal(profilePolicy({...profile,thinkingType:'disabled'}).outputLimit,8192);
  assert.equal(profilePolicy({...profile,maxTokens:8192}).outputLimit,8192);
  assert.equal(profilePolicy({...profile,detectedMaxTokens:16000}).outputLimit,16000);
  assert.equal(profilePolicy({...profile,contextWindowK:32}).outputLimit,8000);
  assert.equal(profilePolicy({...profile,model:'fixture'}).outputLimit,8192);
  assert.equal(profilePolicy({...profile,model:'fixture',thinkingType:'enabled'}).outputLimit,32000);
});

test('output diagnostics distinguish reasoning exhaustion from a truncated answer',()=>{
  const empty=outputLimitDiagnostic({usage:{output:8192,reasoning:8192},content:[{type:'thinking'}]});
  assert.match(empty,/其中推理 8192 token.*未生成正文或工具调用/);
  assert.match(outputLimitDiagnostic({usage:{output:8192,reasoning:100},content:[{type:'text',text:'partial'}]}),/返回内容可能不完整/);
});
