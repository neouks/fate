import test from 'node:test';
import assert from 'node:assert/strict';
import {validateToolArguments} from '@earendil-works/pi-ai/utils/validation';
import {createReferenceGuard} from './reference-bindings.js';
import {prepareToolGeneration} from './tool-generation.js';

const name='archive_pages';
const item={type:'object',required:['ref'],additionalProperties:false,properties:{
  ref:{type:'string'},version:{type:'integer',minimum:0},offset:{type:'integer',minimum:0},
}};
const fn={name,description:'fixture',parameters:{type:'object',required:['items'],properties:{items:{type:'array',items:item}}}};
const tools=[{type:'function',function:fn}];
const enabled=new Set([name]);
const inputs=[{ref:'node:11',version:0},{ref:'node:12',version:0}];
const failed={ref:'node:13',version:0},success={ref:'archive:1:response'};
const pair=(items:unknown[],result:unknown)=>[
  {role:'assistant',tool_calls:[{id:'call',function:{name,arguments:JSON.stringify({items})}}]},
  {role:'tool',tool_call_id:'call',content:JSON.stringify(result)},
];
const prior=pair(inputs,{items:inputs.map(x=>({...x,read_receipt:{version:1,coordinate:x}}))});
const mixed=pair([failed,success],{failed:1,succeeded:1,items:[
  {ref:failed.ref,error_code:'READ_VERSION_CHANGED',current_version:3,read_options:[{ref:failed.ref,version:3}]},
  {...success,content:'omitted'},
]});
function expect(messages:unknown[],items:unknown[],pass:boolean){
  const input={messages,tools},before=structuredClone(input);
  const issue=createReferenceGuard(input.messages,enabled);
  const body=prepareToolGeneration(input) as typeof input;
  assert.deepEqual(input,before);
  assert.deepEqual(body.messages,messages);
  const args={items},check=()=>validateToolArguments(body.tools[0]!.function as never,{id:'t',name,type:'toolCall',arguments:args as never});
  assert.deepEqual(check(),args); // Well-typed values can still be stale.
  assert.deepEqual(body.tools, (prepareToolGeneration({tools,messages:[]}) as typeof input).tools);
  assert.equal(!issue(name,args),pass);
  assert.equal(issue('unrelated',args),undefined);
}

test('reference and version must be co-located, never inferred from a different record or model arguments',()=>{
  const history=[...prior,{role:'user',content:'node:13 version=0'}];
  expect(history,[failed,success],false);
  expect(history,[{ref:failed.ref},success],true);
  expect(history,[{...inputs[0],offset:1500}],true);
  expect(history,[{...inputs[0],version:1}],false);
  expect([prior[0]],[inputs[0]],false);
  expect(pair(inputs,{items:inputs.map(x=>({...x,read_receipt:{version:0}}))}),[inputs[0]],false);
  expect([{role:'user',content:JSON.stringify({items:[{content:JSON.stringify(failed)}]})}],[failed],false);
  expect([{role:'user',content:[{type:'text',text:'snapshot\n'+JSON.stringify({updates:[{upsert:[failed]}]})}]}],[failed],true);
});

test('mixed failure isolates the retry while new reads and later turns stay independent',()=>{
  const history=[...prior,...mixed],retry={...failed,version:3};
  expect(history,[retry,{ref:'archive:1'}],false);
  expect(history,[retry,success],false);
  expect(history,[retry],true);
  expect(history,[failed],false);
  expect(history,[{ref:'archive:1'},...inputs],true);
  expect([...history,{role:'user',content:'new'}],[retry,success],true);
  assert.equal(createReferenceGuard(history,new Set())(name,{items:[failed]}),undefined);
});

test('a newer receipt supersedes a previously authorized version, with no cross-session state',()=>{
  const old=pair([failed],{items:[{...failed,read_receipt:{coordinate:failed}}]});
  expect([...old,...mixed],[failed],false);
  expect(old,[failed],true);
  expect([],[failed],false);
  expect([],[{ref:failed.ref}],true);
});

test('a rejected retry cannot unlock the same invalid batch on the following correction',()=>{
  const bad=[{...failed,version:3},success];
  const history=[...mixed,...pair(bad,{error_code:'TOOL_ARGUMENT_INVALID',executed:false}),{role:'user',content:'【本次参数纠正】'}];
  expect(history,bad,false);
  expect(history,[bad[0]],true);
});

test('PI block notices preserve retry isolation and only the newest 128 locks remain eligible',()=>{
  const bad=[{...failed,version:3},success];
  const history=[...mixed,...pair(bad,{error_code:'TOOL_ARGUMENT_INVALID',executed:false}),
    {role:'user',content:[{type:'text',text:'【本次参数纠正】仅对下一条回复有效'}]}];
  expect(history,bad,false);
  expect(history,[bad[0]],true);
  const entries=Array.from({length:129},(_,i)=>({ref:'book:'+i,version:i}));
  const messages=[{role:'user',content:JSON.stringify({items:entries})}];
  expect(messages,[entries[0]],false);
  expect(messages,[entries[1],entries[128]],true);
});
