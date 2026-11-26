// Isolated frontend preview only. Every API response is synthetic; writes and
// external requests are blocked. No model, backend or real task is contacted.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdirSync} from 'node:fs';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const origin=process.env.FATE_TEST_ORIGIN;
assert.ok(origin,'FATE_TEST_ORIGIN is required');
if(process.env.FATE_SCREENSHOTS)mkdirSync(process.env.FATE_SCREENSHOTS,{recursive:true});
const ts='2026-11-18T00:00:00Z';
const browser=await chromium.launch({channel:'chrome',headless:true});
try {
 for(const [width,theme] of [[1440,'light'],[390,'dark']])for(const known of [true,false]){
  const context=await browser.newContext({viewport:{width,height:1000},colorScheme:theme});
  await context.addCookies([{name:'series_token',value:'fixture',url:origin},{name:'theme_mode',value:theme,url:origin}]);
  await context.addInitScript(()=>{localStorage.setItem('series_token','fixture');window.EventSource=class extends EventTarget{static CLOSED=2;readyState=1;close(){this.readyState=2;}};});
  const usage={input_tokens:949_000_000,uncached_input_tokens:118_000_000,cache_read_tokens:831_000_000,cache_write_tokens:0,output_tokens:10_000_000,
    cache_measured_input_tokens:known?949_000_000:948_000_000,cache_measured_read_tokens:831_000_000,
    input_semantics:known?'inclusive_cache':'unknown',input_complete:known,usage_complete:known,calls:12221,calls_complete:true,source:'usage_ledger'};
  const task={id:'501',name:'Token 展示合成任务',description:'只核对本地展示',goal:'核对合成文本',status:'paused',paused:true,created_at:ts,updated_at:ts,exploration_id:301,tokens:usage};
  const node={id:'201',type:'intent',state:'done',payload:JSON.stringify({summary:'核对合成文件'}),origin:'planner',ts};
  const activity={seq:1,kind:'text',summary:'合成结果',detail:'合成结果',ts,worker:'work#1',intent_id:'201',turn_id:'fixture-turn',metadata:{turn_id:'fixture-turn',final_answer:true}};
  const errors=[],writes=[];
  await context.route('**/*',route=>{
   const req=route.request(),u=new URL(req.url()),p=u.pathname,ok=json=>route.fulfill({status:200,json});
   if(u.origin!==origin)return route.abort();
   if(!p.startsWith('/api/'))return route.continue();
   if(req.method()!=='GET'){writes.push(p);return route.abort();}
   if(p==='/api/tasks/501')return ok(task);
   if(p==='/api/tasks/501/session-model')return ok({profile_id:null,resolution:{profile_id:1}});
   if(p==='/api/tasks/501/session-controls')return ok({thinking_level:'auto',thinking_options:[],can_compact:false,compacting:false,effective:'next_run'});
   if(p==='/api/tasks')return ok({tasks:[task],total:1});
   if(p==='/api/tasks/summary')return ok({total:1,by_status:{paused:1}});
   if(p==='/api/assets/counts')return ok({});
   if(p==='/api/exploration/main-sessions')return ok({sessions:[{seq:0,created_at:ts}],current:0});
   if(p.includes('/intents'))return ok({items:[node],completed_count:1});
   if(p==='/api/exploration/activity/history')return ok({items:[activity],snapshot_cursor:1,cursor:1,earliest_cursor:1,latest_cursor:1,has_more:false,running:false});
   if(p.endsWith('/turns'))return ok({items:[{turn_id:'fixture-turn',role:'worker',worker:'work#1',status:'completed',revision:1,started_at:ts,finished_at:ts,models:['fixture'],steps:2,tool_calls:0,failed_tool_calls:0,final_activity:activity,
    usage:{input:980,...known?{uncached_input:100}:{},output:20,cache_read:800,cache_write:80,total:1000,incomplete:!known,source:'usage_ledger',compaction_requests:0,compaction_tokens:0,failed_requests:0,failed_request_tokens:0}}]});
   if(p==='/api/exploration/tokens')return ok({total:usage,workers:[],sessions:[{session:'intent:201',...usage}]});
   if(p==='/api/llm/records/by-model')return ok({models:[{model:'fixture-model',...usage}]});
   if(p==='/api/tokens/usage')return ok({total:usage,by_profile:[],daily:[{date:'2026-11-18',profile_id:null,profile_name:'fixture',...usage}]});
   if(p.includes('/findings'))return ok([]);
   if(p.endsWith('/agents'))return ok({agents:[]});
   if(p.includes('/llm')||p.includes('/profiles'))return ok([]);
   if(p.endsWith('/status'))return ok({running:false,initialized:true});
   return ok({items:[],total:0,goals:[],constraints:[],conversations:[],sources:[],assets:[],rows:[],scope:[],servers:[],skills:[],tools:[],counts:{},categories:[]});
  });
  const page=await context.newPage();page.setDefaultTimeout(20000);page.setDefaultNavigationTimeout(120000);page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin+'/function/tasks/detail?id=501&tab=sessions&section=chat&intent=201');
  const worker=page.getByRole('button',{name:/#201.*核对合成文件/});
  await worker.waitFor({timeout:5000}).catch(async()=>{await page.getByRole('button',{name:'执行过程',exact:true}).click();});
  await worker.click();
  const taskTotal = page.getByText('任务总计', {exact:true}).locator('..');
  await taskTotal.waitFor();
  assert.match(await taskTotal.innerText(),/任务总计\s*·\s*入\s*949M\s*缓\s*831M\s*出\s*10M/);
  await taskTotal.focus();
  await page.getByRole('tooltip').filter({hasText:'非缓存输入'}).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'执行详情',exact:true}).click();
  const popover=page.locator('[data-slot="popover-content"]');
  await popover.getByText('非缓存输入',{exact:true}).waitFor();
  assert.match(await popover.innerText(),known?/非缓存输入\s+100/:/非缓存输入\s+未知/);
  assert.match(await popover.innerText(),/总量\s+1,000/);
  await page.keyboard.press('Escape');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'session mobile layout overflows');
  if(process.env.FATE_SCREENSHOTS)await page.screenshot({path:`${process.env.FATE_SCREENSHOTS}/sessions-${width}-${known}.png`});
  await page.goto(origin+'/function/tasks/detail?id=501&section=overview');
  await page.getByText('LLM Token 用量',{exact:false}).first().waitFor();
  const model=page.getByRole('row').filter({hasText:'fixture-model'});
  await model.waitFor();
  const labels=['输入','缓存读','输出'];
  const headings=await page.getByRole('table').filter({has:model}).getByRole('columnheader').allTextContents();
  assert.deepEqual(headings,['模型','调用','输入','输出','缓存读','命中率']);
  const values=await model.locator('td').allTextContents();
  assert.deepEqual(values.slice(1,5),['12221',known?'949M':'949M（已记录）','10M','831M']);
  assert.equal(values[5],known?'88%':'88%已计量');
  if(process.env.FATE_SCREENSHOTS)await model.screenshot({path:`${process.env.FATE_SCREENSHOTS}/model-${width}-${known}.png`});
  await page.goto(origin+'/function/tasks');
  const taskRow=page.getByRole('row').filter({hasText:task.name});
  await taskRow.waitFor();
  assert.match(await taskRow.innerText(),/入\s*949M\s*缓\s*831M\s*出\s*10M/);
  await taskRow.getByRole('button',{name:`预览任务 #${task.id} 运行状态`}).click();
  const preview=page.locator('[aria-labelledby="task-preview-token"]');
  await preview.waitFor();
  assert.deepEqual(await preview.locator('dt').allTextContents(),labels);
  assert.deepEqual(await preview.locator('dd').allTextContents(),['949M','831M','10M']);
  await page.goto(origin+'/dashboard');
  const dashboard=page.locator('[data-slot="card"]').filter({hasText:'LLM Token 消耗'});
  await dashboard.locator('.recharts-bar-rectangles').nth(2).waitFor();
  assert.match(await dashboard.innerText(),/输入\s*949M\s*缓存读\s*831M\s*输出\s*10M/);
  const dashboardRate=dashboard.getByText('缓存命中率',{exact:true}).locator('..');
  assert.match(await dashboardRate.innerText(),known?/88%$/:/88%\s*已计量$/);
  await dashboard.locator('.recharts-bar-rectangles').first().locator('path').hover();
  const chartTooltip=dashboard.locator('.recharts-tooltip-wrapper');
  assert.match(await chartTooltip.innerText(),/输入\s*949M\s*缓存读\s*831M\s*输出\s*10M/);
  assert.equal((await chartTooltip.innerText()).includes('已记录用量'),!known);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'dashboard mobile layout overflows');
  if(process.env.FATE_SCREENSHOTS)await page.screenshot({path:`${process.env.FATE_SCREENSHOTS}/dashboard-${width}-${known}.png`});
  assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
  console.log(`PASS token display ${width}px ${theme} ${known?'complete':'unknown'}`);
  await context.close();
 }
}finally{await browser.close();}
