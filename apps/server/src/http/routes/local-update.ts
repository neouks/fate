import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {closeSync,copyFileSync,existsSync,mkdirSync,openSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import type {FastifyInstance} from 'fastify';
import {targetProxy} from '../../egress/upstream.js';

type UpdatePhase='preparing'|'ready'|'installing'|'starting'|'completed'|'failed';
type UpdateStatus={jobId:string;phase:UpdatePhase;message:string;version:string|null;updatedAt:number};

function statusFile(home:string){return path.join(home,'runtime','update-status.json');}

function readStatus(home:string):UpdateStatus|null {
  try{return JSON.parse(readFileSync(statusFile(home),'utf8')) as UpdateStatus;}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}
}

function writeStatus(home:string,status:UpdateStatus){
  const file=statusFile(home),temporary=`${file}.${process.pid}.tmp`;
  writeFileSync(temporary,JSON.stringify(status)+'\n',{mode:0o600});
  try{renameSync(temporary,file);}finally{rmSync(temporary,{force:true});}
}

export function registerLocalUpdateRoutes(app:FastifyInstance,version:string){
  app.get('/api/about/update-status',async()=>{
    const home=process.env.FATE_HOME;
    return {status:home?readStatus(home):null};
  });
  app.post('/api/about/install-update',async(req,reply)=>{
    if(process.env.FATE_DEPLOYMENT!=='local')return reply.code(409).send({error:'自动更新仅支持受管理的本地部署'});
    if(!req.headers['x-fate-token']&&!req.headers.authorization)
      return reply.code(403).send({error:'更新需要显式登录令牌'});
    if(req.headers.origin){
      try{if(new URL(req.headers.origin).host!==req.headers.host)
        return reply.code(403).send({error:'更新只能从当前服务页面发起'});}
      catch{return reply.code(403).send({error:'请求来源无效'});}
    }
    const home=process.env.FATE_HOME;
    const entry=process.argv[1];
    if(!home||!entry)return reply.code(409).send({error:'当前服务不是受管理的本地部署'});
    const root=path.resolve(path.dirname(entry),'../../..');
    const source=path.join(root,'packaging','release');
    if(!existsSync(path.join(source,'local_update_supervisor.py')))
      return reply.code(409).send({error:'当前安装缺少自动更新组件'});
    const previous=readStatus(home);
    if(previous&&!['failed','completed'].includes(previous.phase)&&Date.now()/1000-previous.updatedAt<1800)
      return reply.code(409).send({error:'已有更新正在进行'});
    const address=app.server.address();
    if(!address||typeof address==='string')return reply.code(503).send({error:'服务监听地址不可用'});
    const host=address.address==='0.0.0.0'||address.address==='::'?'127.0.0.1':address.address;
    const jobId=randomUUID();
    const runtime=path.join(home,'runtime','update');
    mkdirSync(runtime,{recursive:true,mode:0o700});
    for(const name of ['local_update_supervisor.py','online_update.py'])
      copyFileSync(path.join(source,name),path.join(runtime,name));
    const initial:UpdateStatus={jobId,phase:'preparing',message:'正在检查更新并准备交付文件',version:null,updatedAt:Math.floor(Date.now()/1000)};
    writeStatus(home,initial);
    const logs=path.join(home,'logs');mkdirSync(logs,{recursive:true});
    const log=openSync(path.join(logs,`update-${jobId}.log`),'a',0o600);
    let child;
    try{
      const proxy=await targetProxy(app.db);
      const proxyEnv=/^https?:\/\//i.test(proxy)?{HTTPS_PROXY:proxy,https_proxy:proxy}:{};
      child=spawn(process.env.FATE_PYTHON_EXECUTABLE|| (process.platform==='win32'?'python':'python3'),[
        path.join(runtime,'local_update_supervisor.py'),'--root',root,'--home',home,
        '--job',jobId,'--parent',String(process.pid),'--current',version,
        '--node',process.execPath,'--host',host,'--port',String(address.port),
      ],{cwd:runtime,env:{...process.env,...proxyEnv,PYTHONUTF8:'1',PYTHONDONTWRITEBYTECODE:'1'},
        stdio:['ignore',log,log],detached:true,windowsHide:true});
      await new Promise<void>((resolve,reject)=>{child!.once('spawn',resolve);child!.once('error',reject);});
      child.unref();
    }catch(error){
      writeStatus(home,{...initial,phase:'failed',message:`无法启动更新进程：${String(error)}`,updatedAt:Math.floor(Date.now()/1000)});
      return reply.code(500).send({error:'无法启动更新进程'});
    }finally{closeSync(log);}
    const timer=setInterval(()=>{
      try{
        const status=readStatus(home);
        if(status?.jobId!==jobId||status.phase==='failed'||status.phase==='completed')clearInterval(timer);
        else if(status.phase==='ready'){
          clearInterval(timer);
          process.emit('SIGTERM');
        }
      }catch(error){app.log.error(error,'无法读取更新进度');clearInterval(timer);}
    },500);
    timer.unref();
    return reply.code(202).send({jobId});
  });
}
