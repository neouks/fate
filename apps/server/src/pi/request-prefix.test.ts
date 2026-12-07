import assert from 'node:assert/strict';
import test from 'node:test';
import {seriesRuntimeToolPrompt} from '../agent/series-exact-prompts.js';
import {sharedHostContext,createToolOrder} from './request-prefix.js';

test('stable role instructions are identical across Worker directories',()=>{
 const tools=['read','bash','context_get','traffic_search'];
 const a=seriesRuntimeToolPrompt('worker','/data/tasks/1/i20',tools,true);
 const b=seriesRuntimeToolPrompt('worker','/data/tasks/2/workspaces/workers/21',tools,true);
 assert.equal(a,b);assert.ok(!a.includes('/data/'));assert.match(a,/scripts\//);assert.match(a,/outputs\//);
 assert.notEqual(seriesRuntimeToolPrompt('worker','/a',tools),seriesRuntimeToolPrompt('worker','/b',tools));
});

test('common task material precedes child identity and cwd',()=>{
 const a=sharedHostContext('/a','shared task','intent 1'),b=sharedHostContext('/b','shared task','intent 2');
 assert.deepEqual(a[0],b[0]);
 assert.deepEqual(a.map(m=>m.customType),['host_task_context','host_assignment','host_execution_context']);
 assert.equal(JSON.parse(a[2]!.content).cwd,'/a');
});

test('tool additions append and revoked tools are never restored',()=>{
 const tool=(name:string)=>({type:'function',function:{name,parameters:{type:'object'}}});
 let saved:unknown;const order=createToolOrder(()=>saved,value=>{saved=value;});
 const names=(p:unknown)=>(p as {tools:ReturnType<typeof tool>[]}).tools.map(t=>t.function.name);
 assert.deepEqual(names(order({tools:[tool('z'),tool('b')]})),['b','z']);
 assert.deepEqual(names(order({tools:[tool('a'),tool('b'),tool('z')]})),['b','z','a']);
 const resume=createToolOrder(()=>saved);
 assert.deepEqual(names(resume({tools:[tool('a'),tool('z')]})),['z','a']);
});
