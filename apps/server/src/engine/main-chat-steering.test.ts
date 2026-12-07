import assert from 'node:assert/strict';
import test from 'node:test';
import {Engine} from './engine.js';

type Chat = {controller:AbortController;done:Promise<string>;ready:Promise<{phase:'running'|'closing';steer(message:string):Promise<'queued'|'handled'>}>};

function fixture(chats:Map<string,Chat>):Engine {
  const engine=Object.create(Engine.prototype) as Engine;
  (engine as unknown as {chats:Map<string,Chat>}).chats=chats;
  (engine as unknown as {emitActivity:()=>void}).emitActivity=()=>{};
  return engine;
}

test('main chat accepts a correction during an active reply',async()=>{
  const messages:string[]=[];
  const chats=new Map<string,Chat>([['7:2',{controller:new AbortController(),done:new Promise<string>(()=>{}),
    ready:Promise.resolve({phase:'running',steer:async message=>{messages.push(message);return 'queued';}})}]]);
  assert.deepEqual(await fixture(chats).steerMainChat(7,2,'调整当前验证路线'),{status:'queued'});
  assert.deepEqual(messages,['调整当前验证路线']);
});

test('main chat rejects corrections after completion or without an active reply',async()=>{
  const ended=new Map<string,Chat>([['7:0',{controller:new AbortController(),done:Promise.resolve('done'),
    ready:new Promise(()=>{})}]]);
  await assert.rejects(fixture(ended).steerMainChat(7,0,'继续'),/回复已结束/);
  await assert.rejects(fixture(new Map()).steerMainChat(7,0,'继续'),/没有运行中的回复/);
  await assert.rejects(fixture(new Map()).steerMainChat(7,0,' '.repeat(2)),/1–4000/);
});
