import {createServer} from 'node:http';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import assert from 'node:assert/strict';
import test from 'node:test';
import {openRecordedResponse} from './target-transport.js';

for(const phase of ['headers','body','complete']){
  test('recorded HTTP cancellation and cleanup: '+phase,{timeout:3000},async t=>{
    const server=createServer((_request,response)=>{
      if(phase==='body')response.write('partial');
      if(phase==='complete')response.end('done');
    });
    t.after(()=>{server.closeAllConnections();server.close();});
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const target=new URL('http://127.0.0.1:'+(server.address() as AddressInfo).port);
    const controller=new AbortController();
    const arrived=once(server,'request');
    const pending=openRecordedResponse(target,{method:'GET',headers:{},signal:controller.signal},'');
    const [req]=await arrived;
    if(phase==='headers'){
      const closed=once(req.socket,'close');
      controller.abort('pause');
      await assert.rejects(pending,err=>err==='pause');
      await closed;
      return;
    }
    const {response}=await pending;
    const read=(async()=>{let text='';for await(const part of response)text+=part;return text;})();
    if(phase==='complete'){assert.equal(await read,'done');return;}
    const closed=once(req.socket,'close');
    controller.abort('pause');
    await assert.rejects(read);
    await closed;
    assert.ok(response.destroyed);
  });
}
