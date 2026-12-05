import assert from 'node:assert/strict';
import test from 'node:test';
import type {Database} from '../db/index.js';
import {applyToolBindings} from '../agent/tool-bindings.js';
import {webSearchAllowed,webSearchSettings,WEB_ACCESS_SETTING} from './web-access-config.js';

test('search defaults to configured Exa and follows tool bindings, including legacy disabled settings',async()=>{
 const agents=[{key:'planner',enabled:true},{key:'worker',enabled:true},{key:'paused',enabled:false}];
 const binding={key:'web_search',enabled:true,agents:['planner','paused'],description:''};
 const config={sources:['exa'],default_source:'auto',keys:{deepseek:''},searxng_url:'',proxy:''};
 const db={
  platform:()=>({
   getSetting:async(key:string)=>key===WEB_ACCESS_SETTING?JSON.stringify(config):key==='web_search_enabled'?'false':null,
   getAgentByKey:async(key:string)=>agents.find(agent=>agent.key===key),
   listAgents:async()=>agents,
  }),
  query:async()=>({rows:[binding]}),
 } as unknown as Database;
 assert.equal(await webSearchAllowed(db,'planner'),true);
 assert.equal(await webSearchAllowed(db,'paused'),false);
 const settings=await webSearchSettings(db);
 assert.equal(settings.ready,true);
 assert.deepEqual(settings.effective_agent_roles,['planner']);
 assert.deepEqual((await applyToolBindings(db,'planner',[{name:'web_search'}])).map(tool=>tool.name),['web_search']);
 assert.deepEqual(await applyToolBindings(db,'worker',[{name:'web_search'}]),[]);
});
