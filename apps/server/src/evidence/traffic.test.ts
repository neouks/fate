import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import {openDatabase} from '../db/index.js';
import {configureEvidenceStore} from './blobs.js';
import {startRecordingGateway} from '../egress/recording.js';
import {proxyAuthorizationHeader,taskCredentials} from '../egress/credentials.js';
import {registerEvidenceRoutes} from '../http/routes/evidence.js';
import {registerFindingReproductionRoutes,reportJobState} from '../http/routes/finding-reproduction.js';
import {contextEvidence} from '../tools/context-evidence.js';
import {conversationDomainTools} from '../tools/conversations.js';
import {runContext} from '../tools/context.js';
import {executionTools} from '../agent/roles.js';
import {evidenceRequest} from './http.js';
import {searchTraffic} from './search.js';
import {bindEvidence,downloadEvidencePacket,evidenceSnapshot} from './store.js';
import {assembleReport,reportEvidenceIssues,type Reproduction} from './reproduction.js';
import {captureBody,MAX_CAPTURE_BYTES,recordedHead,validPacketHead} from './packets.js';

test('report completeness requires more than a verified shell log',()=>{
 const capture=captureBody();
 capture.append(Buffer.alloc(MAX_CAPTURE_BYTES));
 assert.equal(capture.state(true),'complete');
 capture.append(Buffer.from([1]));
 assert.equal(capture.bytes().length,MAX_CAPTURE_BYTES);
 assert.equal(capture.state(true),'truncated');
 const head=recordedHead('HTTP/1.1 200 Fine',['Set-Cookie','a=1','Set-Cookie','b=2','Proxy-Authenticate','internal']);
 assert.equal(head,'HTTP/1.1 200 Fine\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2');
 assert.ok(validPacketHead(head,'response'));
 assert.equal(validPacketHead('GET / HTTP/1.1','request'),false);
 const repro:Reproduction={entry_point:'https://example.test',prerequisites:[],provenance:'',steps:[
  {id:'step',action:'发送 HTTP 请求',request:'curl example.test',response:'result',proves:'',expected:'',verified:true},
 ]};
 assert.equal(reportEvidenceIssues(repro).length,1);
 const record={report_revision:3,evidence_version:0,report_evidence_version:0,reproduction:repro};
 assert.equal(reportJobState({status:'completed',report_revision:2},record)?.status,'incomplete');
 assert.match(assembleReport(record),/HTTP 步骤缺少完整/);
});

test('proxy and built-in capture, packet reads, binding and report receipts', {
 skip:!process.env.FATE_TRAFFIC_TEST_DSN, timeout:30000,
},async t=>{
 process.env.SERIES_PG_DSN=process.env.FATE_TRAFFIC_TEST_DSN;
 const db=await openDatabase();
 t.after(()=>db.close());
 const root=await mkdtemp(path.join(tmpdir(),'fate-traffic-test-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 configureEvidenceStore(db,root);
 const target=createServer((req,res)=>{
  if(req.url==='/broken'){
   res.writeHead(200,{'Content-Length':500});
   res.write('partial');
   setTimeout(()=>res.destroy(),20);
   return;
  }
  if(req.url==='/large'){res.end(Buffer.alloc(280000,0x61));return;}
  if(req.url==='/binary'){res.end(Buffer.from([0,255,1,5]));return;}
  req.resume();
  req.once('end',()=>{
   res.writeHead(201,'Recorded',['Content-Type','text/plain','Set-Cookie','a=1','Set-Cookie','b=2']);
   res.end('完整正文');
  });
 }).listen(0,'127.0.0.1');
 await once(target,'listening');
 t.after(()=>new Promise<void>(resolve=>target.close(()=>resolve())));
 const address=target.address();
 assert.ok(address&&typeof address==='object');
 const upstream='http://127.0.0.1:'+address.port;
 const task=await db.tasks().createTask('Local packet test','Read a synthetic response');
 const other=await db.tasks().createTask('Other local task','Verify evidence ownership');
 await db.query("UPDATE tasks SET status='running',paused=false,queued=false WHERE id=$1",[task.id]);
 await db.platform().setSetting('traffic_capture','true');
 const intent=await db.exploration(task.exploration_id).addNode('intent',{},0,'running','fixture',[]);
 const ctx=runContext(db,task.id,task.exploration_id,'worker',{intentID:intent});
 const gateway=await startRecordingGateway(db,'127.0.0.1',0,root);
 t.after(()=>gateway.close());
 const shell=(await executionTools(ctx,root,{egressAddr:gateway.addr,egressScope:'worker:'+intent})).tools.find(tool=>tool.name==='bash');
 assert.ok(shell);
 const shellResult=await shell.execute('fixture-shell',{command:
  "node -e 'const proxy = new URL(process.env.HTTPS_PROXY); if (!proxy.username.startsWith(\"series-task-\")) process.exit(1); console.log(\"task-proxy-configured\")'",
 });
 assert.ok(shellResult.content.some(part=>part.type==='text'&&part.text.includes('task-proxy-configured')));
 const credentials=taskCredentials(task.id,'worker:'+intent);
 assert.ok(credentials);
 const served=await new Promise<string>((resolve,reject)=>{
  const req=request(new URL(gateway.proxyURL()),{method:'POST',path:upstream+'/proxy',headers:{
   'Host':new URL(upstream).host,'Proxy-Authorization':proxyAuthorizationHeader(credentials),'Content-Length':'3',
  }},res=>{
   const data:Buffer[]=[];
   res.on('data',chunk=>data.push(chunk));
   res.once('end',()=>resolve(Buffer.concat(data).toString()));
   res.once('error',reject);
  });
  req.once('error',reject);
  req.end('abc');
 });
 assert.equal(served,'完整正文');
 const proxy=(await searchTraffic(db,task.id,{query:'/proxy',intent_id:intent,complete:true})).items[0]!;
 assert.equal(proxy.capture.source,'proxy');
 const savedProxy=await evidenceSnapshot(db,proxy.id,task.id);
 assert.match(String(savedProxy.req_head),/^POST (?:http:\/\/\S+)?\/proxy HTTP\/1.1\r\n/i);
 assert.doesNotMatch(String(savedProxy.req_head),/Proxy-Authorization/i);
 assert.match(String(savedProxy.resp_head),/^HTTP\/1.1 201 Recorded/);
 assert.match(String(savedProxy.resp_head),/Set-Cookie: a=1\r\nSet-Cookie: b=2/i);

 const direct=await evidenceRequest(ctx,{url:upstream+'/large'});
 const binary=await evidenceRequest(ctx,{url:upstream+'/binary'});
 await assert.rejects(evidenceRequest(ctx,{url:upstream+'/broken'}),error=>{
  assert.equal((error as {details?:{stored_body_truncated?:boolean}}).details?.stored_body_truncated,true);
  return true;
 });
 const broken=(await searchTraffic(db,task.id,{query:'/broken',complete:false})).items[0]!;
 assert.equal(broken.capture.request,'complete');
 assert.equal(broken.capture.response,'truncated');
 const directSnapshot=await evidenceSnapshot(db,direct.traffic_id,task.id);
 assert.match(String(directSnapshot.req_head),/^GET \/large HTTP\/1.1\r\nHost:/i);
 const download=await downloadEvidencePacket(db,directSnapshot,'response');
 assert.ok(download.subarray(-280000).equals(Buffer.alloc(280000,0x61)));

 const items=await searchTraffic(db,task.id,{limit:1,complete:true});
 assert.equal(items.items.length,1);
 assert.ok(items.next);
 assert.notEqual((await searchTraffic(db,task.id,items.next)).items[0]!.id,items.items[0]!.id);
 await assert.rejects(searchTraffic(db,task.id,{...items.next,complete:false}),/游标/);
 const packet=await contextEvidence(ctx,{ref:'traffic:'+binary.traffic_id+':response:packet'});
 assert.ok(packet&&'encoding' in packet&&packet.encoding==='base64');
 assert.ok(Buffer.from(packet.content,'base64').subarray(-4).equals(Buffer.from([0,255,1,5])));
 await assert.rejects(evidenceSnapshot(db,binary.traffic_id,other.id),/当前任务/);

 const finding=Number((await db.query("INSERT INTO findings(task_id,summary,evidence) VALUES($1,'Packet report','shell log') RETURNING id",[task.id])).rows[0]!.id);
 const app=Fastify();
 t.after(()=>app.close());
 app.decorate('db',db);
 registerEvidenceRoutes(app);
 registerFindingReproductionRoutes(app);
 const base='/api/exploration/findings/'+finding;
 const edit=await app.inject({method:'PATCH',url:base+'/reproduction',payload:{reproduction:{steps:[]}}});
 assert.equal(edit.statusCode,404);
 const attached=await app.inject({method:'POST',url:base+'/traffic-bindings',payload:{traffic_id:direct.traffic_id,evidence_version:0,role:'proof'}});
 assert.equal(attached.statusCode,200,attached.body);
 assert.equal(attached.json().version,1);
 const duplicate=await bindEvidence(db,finding,[{traffic_id:direct.traffic_id}],task.id,{version:1});
 assert.equal(duplicate.version,1);
 assert.equal(duplicate.changed,false);
 await assert.rejects(bindEvidence(db,finding,[{traffic_id:direct.traffic_id}],other.id),/当前任务/);

 const tools=conversationDomainTools(runContext(db,task.id,task.exploration_id,'reporter'),undefined);
 async function invoke(name:string,args:Record<string,unknown>){
  const result=await tools.find(tool=>tool.name===name)!.execute('fixture-'+name,args);
  return JSON.parse((result.content[0] as {text:string}).text);
 }
 async function readFinding(){
  let page=await invoke('get_finding',{finding_id:finding});
  while(page.next)page=await invoke('get_finding',page.next);
  assert.equal(page.read_complete,true);
 }
 await readFinding();
 const sections={description:'已记录本地样例返回结果。',discovery:{},impact:[],remediation:[]};
 const incomplete=await invoke('update_finding_report',{finding_id:finding,evidence_version:1,report_revision:0,report_sections:sections});
 assert.equal(incomplete.saved,true);
 assert.equal(incomplete.complete,false);
 await readFinding();
 const steps=[{id:'sample',action:'读取已记录的 HTTP 响应',request:'',response:'',proves:'返回完整样例',traffic_id:direct.traffic_id}];
 const complete=await invoke('update_finding_report',{finding_id:finding,evidence_version:1,report_revision:1,report_sections:sections,reproduction:{steps}});
 assert.equal(complete.complete,true,JSON.stringify(complete));
 const result=await app.inject({method:'GET',url:base+'/reproduction'});
 assert.equal(result.statusCode,200,result.body);
 assert.deepEqual(result.json().report_issues,[]);
 assert.equal(result.json().reproduction.steps[0].packet_download,true);
 assert.doesNotMatch(result.json().markdown,/\/api\/traffic\/exchange/);
 const inUse=await app.inject({method:'DELETE',url:base+'/traffic-bindings/'+direct.traffic_id,payload:{evidence_version:1}});
 assert.equal(inUse.statusCode,409,inUse.body);
 await db.query('DELETE FROM traffic_exchanges WHERE id=$1',[direct.traffic_id]);
 const packetRoute='/api/traffic/exchange/'+direct.traffic_id+'/body?side=response&format=packet&task='+task.id;
 const retained=await app.inject({method:'GET',url:packetRoute});
 assert.equal(retained.statusCode,200);
 assert.equal(retained.json().content,download.subarray(0,8192).toString());
 assert.equal(retained.json().total,download.length);
 const attachment=await app.inject({method:'GET',url:packetRoute+'&download=1'});
 assert.equal(attachment.statusCode,404);
 const invalid=await app.inject({method:'GET',url:'/api/traffic/exchange/'+direct.traffic_id+'/body?side=response&task='+other.id});
 assert.equal(invalid.statusCode,404);
});
