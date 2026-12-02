import {spawn,type ChildProcess} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:net';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

export type PiWebConnection={origin:string;cookie:string;expiresAt:number};
export class PiWebService {
  private child?:ChildProcess;
  private pending?:Promise<PiWebConnection>;
  private ready?:PiWebConnection;
  private stopped=false;
  private password='';
  constructor(private directory=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../pi-web')){}
  ensure(){
    if(this.stopped)return Promise.reject(new Error('服务正在关闭'));
    if(this.ready&&this.ready.expiresAt>Date.now()+60000)return Promise.resolve(this.ready);
    if(!this.pending)this.pending=(this.ready?this.renew(this.ready):this.start()).finally(()=>{this.pending=undefined;});
    return this.pending;
  }
  private async login(origin:string,password:string):Promise<PiWebConnection>{
    const response=await fetch(origin+'/pi-web/api/web-auth',{
      method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify({password}),signal:AbortSignal.timeout(1500),
    });
    const cookie=response.headers.getSetCookie().find(value=>value.startsWith('pi_web_session='))?.split(';')[0];
    await response.body?.cancel();
    const expiresAt=Number(cookie?.split('.')[1])*1000;
    if(!response.ok||!cookie||!Number.isFinite(expiresAt)||expiresAt<=Date.now())throw new Error('pi-web 内部登录失败');
    return {origin,cookie,expiresAt};
  }
  private async renew(previous:PiWebConnection){
    const connection=await this.login(previous.origin,this.password);
    if(this.stopped||this.ready!==previous)throw new Error('pi-web 服务已重启，请重试');
    this.ready=connection;return connection;
  }
  private async start():Promise<PiWebConnection>{
    if(!existsSync(path.join(this.directory,'.next/BUILD_ID'))||!existsSync(path.join(this.directory,'node_modules/next/dist/bin/next')))
      throw new Error('pi-web 尚未构建，请执行 node integrations/pi-web/build.mjs 后重试');
    // Only the FATE authenticated proxy is public. Do not attach to an unrelated
    // service on the user's existing 30141 port or reuse its private credential.
    for(let attempt=0;attempt<3;attempt++){
      const port=await new Promise<number>((resolve,reject)=>{
        const server=createServer();server.once('error',reject);
        server.listen(0,'127.0.0.1',()=>{const port=(server.address() as {port:number}).port;server.close(error=>error?reject(error):resolve(port));});
      });
      if(this.stopped)throw new Error('服务正在关闭');
      const password=randomBytes(32).toString('hex');
      this.password=password;
      const child=spawn(process.execPath,[path.join(this.directory,'node_modules/next/dist/bin/next'),'start','-H','127.0.0.1','-p',String(port)],{
        cwd:this.directory,stdio:['ignore','pipe','pipe'],env:{...process.env,NODE_ENV:'production',NEXT_TELEMETRY_DISABLED:'1',
          PI_WEB_HOSTNAME:'127.0.0.1',PI_WEB_ALLOWED_HOSTS:'',PI_WEB_FRAME_ANCESTORS:'',PI_WEB_PASSWORD:password,
          PI_WEB_NO_OPEN:'1',PI_WEB_SKIP_VERSION_CHECK:'1'},
      });
      this.child=child;
      let exited=false,startError:Error|undefined;
      child.stdout?.resume();child.stderr?.resume();
      child.on('error',error=>{startError=error;exited=true;});
      child.once('exit',()=>{exited=true;if(this.child===child){this.child=undefined;this.ready=undefined;}});
      const origin=`http://127.0.0.1:${port}`,deadline=Date.now()+45000;
      while(!exited&&!this.stopped&&Date.now()<deadline){
        try{
          const connection=await this.login(origin,password);
          if(!exited&&!this.stopped){this.ready=connection;return connection;}
        }catch{/* listener not ready yet */}
        await delay(200);
      }
      await this.stopChild(child);
      if(startError)throw startError;
      if(this.stopped)throw new Error('服务正在关闭');
    }
    throw new Error('pi-web 启动失败，请检查构建产物与 PI 配置');
  }
  private async stopChild(child:ChildProcess){
    if(!child.pid||child.exitCode!==null||child.signalCode!==null)return;
    const done=new Promise<void>(resolve=>child.once('exit',()=>resolve()));
    child.kill('SIGTERM');
    await Promise.race([done,delay(12000,undefined,{ref:false})]);
    if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await Promise.race([done,delay(1000,undefined,{ref:false})]);}
  }
  async close(){this.stopped=true;const child=this.child;if(child)await this.stopChild(child);await this.pending?.catch(()=>{});this.ready=undefined;}
}
