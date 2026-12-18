import test from 'node:test';
import assert from 'node:assert/strict';
import {buildModelSource, type ProfileLike} from './providerFromProfile.js';

// Run the actual request adapters and PI parsers. No external service or executor.
const name='catalog_lookup';
const tool={name,description:'Read catalogue',parameters:{type:'object',properties:{title:{type:'string'}}}};
const book={title:'Book A'};
const other={title:'Book B'};
type Event=Record<string,unknown>;
async function parse(format:ProfileLike['format'],response:Event|Event[]){
  const streaming=Array.isArray(response);
  const source=await buildModelSource({id:0,name:'fixture',model:'fixture',baseURL:'https://fixture.invalid',
    apiKey:'fixture',contextWindowK:32,maxTokens:512,format,streaming});
  const result=await source.modelRuntime.completeSimple(source.model,{
    tools:[tool],messages:[{role:'user',content:'Catalogue fixture',timestamp:0}],
  },{maxTokens:64,fetch:async()=>{
    if(!Array.isArray(response))return Response.json(response);
    const data=response.map(e=>(e.type?'event: '+e.type+'\n':'')+'data: '+JSON.stringify(e)+'\n\n').join('');
    return new Response(data+(format==='openai'?'data: [DONE]\n\n':''),{headers:{'content-type':'text/event-stream'}});
  }});
  return {reason:result.stopReason, error:result.errorMessage,
    calls:result.content.filter(b=>b.type==='toolCall').map(b=>[b.name,b.arguments,b.argumentsError])};
}
const expected=[[name,book,undefined]];
const start=(input:unknown={},id='a',index=0)=>({type:'content_block_start',index,content_block:{type:'tool_use',id,name,input}});
const delta=(partial_json:string,index=0)=>({type:'content_block_delta',index,delta:{type:'input_json_delta',partial_json}});
const stop={type:'content_block_stop',index:0};
const anthropic=(...blocks:Event[])=>[
  {type:'message_start',message:{id:'m',model:'fixture',role:'assistant',content:[],usage:{input_tokens:1,output_tokens:0}}},
  ...blocks,{type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:1}},{type:'message_stop'}];

test('Anthropic preserves a complete initial object with no argument deltas',async()=>{
  const result=await parse('anthropic',anthropic(start(book),stop));
  assert.equal(result.reason,'toolUse',result.error);
  assert.deepEqual(result.calls,expected);
});
test('Anthropic distinguishes empty input, split JSON and interleaved blocks',async()=>{
  const result=await parse('anthropic',anthropic(start(),start({},'b',1),delta('{"tit'),delta(JSON.stringify(other),1),
    {type:'content_block_stop',index:1},delta('le":"Book A"}'),stop));
  assert.deepEqual(result.calls,[...expected,[name,other,undefined]]);
  assert.deepEqual((await parse('anthropic',anthropic(start(),stop))).calls,[[name,{},undefined]]);
});
test('Anthropic never promotes an unfinished preview or ambiguous input to an executable call',async()=>{
  for(const blocks of [[start(),delta('{"title":"unfinished')],[start(book),delta(JSON.stringify(other)),stop],
    [start(),stop,start({},'a',1),{type:'content_block_stop',index:1}],[start(),delta('{}',1),stop]]){
    const result=await parse('anthropic',anthropic(...blocks));
    assert.equal(result.reason,'error',JSON.stringify(blocks));
  }
});
const fn=(id:string,args:unknown,index=0)=>({id,index,type:'function',function:{name,arguments:args}});
const choice=(index:number,call:Event)=>({index,message:{role:'assistant',content:null,tool_calls:[call]},finish_reason:'tool_calls'});
const chat=(...calls:Event[])=>({id:'m',model:'fixture',choices:[{index:0,delta:{tool_calls:calls},finish_reason:'tool_calls'}]});
test('Chat alternatives are never concatenated into the same call',async()=>{
  const first=choice(0,fn('a',JSON.stringify(book))),second=choice(1,fn('b',JSON.stringify(other)));
  const result=await parse('openai',{id:'m',model:'fixture',choices:[second,first]});
  assert.deepEqual(result.calls,expected);
  assert.deepEqual((await parse('openai',[{...chat(),choices:[{...second,delta:second.message}]},chat(fn('a',JSON.stringify(book)))])).calls,expected);
});
test('Chat accepts complete object arguments from compatible providers and preserves strings',async()=>{
  for(const args of [book,JSON.stringify(book)]){
    assert.deepEqual((await parse('openai',{id:'m',model:'fixture',choices:[choice(0,fn('a',args))]})).calls,expected);
    assert.deepEqual((await parse('openai',[chat(fn('a',args))])).calls,expected);
  }
});
test('Chat rejects overlapping IDs or indexes instead of assembling a third argument',async()=>{
  for(const call of [fn('b','"Book A"}',0),fn('a','"Book A"}',1)]){
    const result=await parse('openai',[chat(fn('a','{"title":'),call)]);
    assert.equal(result.reason,'error',JSON.stringify(call));
  }
});
const item=(args:unknown,call_id='a')=>({type:'function_call',id:'fc_1',call_id,name,arguments:args});
const response=(output:Event[])=>({id:'r',object:'response',model:'fixture',status:'completed',output});
test('Responses binds each completed argument to the call that started it',async()=>{
  const final=item(JSON.stringify(book));
  assert.deepEqual((await parse('openai-responses',response([final]))).calls,expected);
  const result=await parse('openai-responses',[
    {type:'response.output_item.added',output_index:0,item:item('')},
    {type:'response.output_item.done',output_index:0,item:item(JSON.stringify(other),'b')},
    {type:'response.completed',response:response([final])},
  ]);
  assert.equal(result.reason,'error');
});

test('Responses preserves object arguments and isolates concurrent call IDs',async()=>{
  const result=await parse('openai-responses',response([item(book)]));
  assert.equal(result.reason,'toolUse',result.error);
  assert.deepEqual(result.calls,expected);
  const first=item(JSON.stringify(book)),second={...item(JSON.stringify(other),'b'),id:'fc_2'};
  const events=[first,second].map((entry,output_index)=>({type:'response.output_item.added',output_index,item:{...entry,arguments:''}}));
  const fragments=[first,second].map((entry,output_index)=>({type:'response.function_call_arguments.delta',output_index,item_id:entry.id,delta:entry.arguments}));
  const final=[first,second].map((entry,output_index)=>({type:'response.output_item.done',output_index,item:entry}));
  const end={type:'response.completed',response:response([first,second])};
  const valid=await parse('openai-responses',[...events,...fragments.reverse(),...final,end]);
  assert.deepEqual(valid.calls,[...expected,[name,other,undefined]]);
  const conflict=await parse('openai-responses',[...events,{...fragments[0],output_index:0},...final,end]);
  assert.equal(conflict.reason,'error');
});
test('Chat isolates interleaved deltas without a repeated name or ID',async()=>{
  const head=chat(fn('a','{"title":"',0),fn('b','{"title":"',1));
  const result=await parse('openai',[
    {...head,choices:head.choices.map(choice=>({...choice,finish_reason:null}))},
    chat({index:1,function:{arguments:'Book B"}'}},{index:0,function:{arguments:'Book A"}'}}),
  ]);
  assert.deepEqual(result.calls,[...expected,[name,other,undefined]]);
});

test('Anthropic non-stream messages preserve objects and reject null or missing inputs',async()=>{
  for(const input of [book,null,undefined]){
    const result=await parse('anthropic',{id:'m',type:'message',role:'assistant',model:'fixture',
      content:[{type:'tool_use',id:'a',name,input}],stop_reason:'tool_use',usage:{input_tokens:1,output_tokens:1}});
    if(input)assert.deepEqual(result.calls,expected);
    else assert.ok(result.reason==='error'||result.calls[0]?.[2]);
  }
});
