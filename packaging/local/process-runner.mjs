import {spawn} from 'node:child_process';
import path from 'node:path';

/** Bounded build/install commands; Ctrl+C cancels instead of retrying another mirror. */
export async function runCommand(command,args,cwd,extraEnv={},label='执行进行中',options={}) {
  const timeoutMs=options.timeoutMs??20*60_000;
  const graceMs=options.graceMs??5000;
  const detached=process.platform!=='win32'&&options.detached!==false;
  const started=Date.now();
  return new Promise((resolve,reject)=>{
    const child=spawn(command,args,{cwd,env:{...process.env,...extraEnv},stdio:options.stdio??'inherit',detached});
    let reason,force;
    const kill=signal=>{
      if(!child.pid)return;
      try {
        if(process.platform==='win32'){
          spawn('taskkill',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore'});
        }else if(detached)process.kill(-child.pid,signal);
        else child.kill(signal);
      }catch(error){if(error.code!=='ESRCH')child.kill(signal);}
    };
    const cancel=(message,code)=>{
      if(reason)return;
      reason=Object.assign(new Error(message),{code});kill('SIGTERM');
      force=setTimeout(()=>kill('SIGKILL'),graceMs);
    };
    const interrupt=()=>cancel('操作已取消','ABORT_ERR');
    const terminate=()=>cancel('操作已终止','ABORT_ERR');
    process.once('SIGINT',interrupt);process.once('SIGTERM',terminate);
    const timeout=setTimeout(()=>cancel(`${label}超时（${Math.round(timeoutMs/1000)} 秒），已停止子进程，请检查网络或构建日志后重试。`,'ETIMEDOUT'),timeoutMs);
    const progress=setInterval(()=>console.log(`${label}，已等待 ${Math.floor((Date.now()-started)/1000)} 秒…`),10000);
    const cleanup=()=>{clearTimeout(timeout);clearTimeout(force);clearInterval(progress);process.removeListener('SIGINT',interrupt);process.removeListener('SIGTERM',terminate);};
    child.once('error',error=>{cleanup();reject(reason??error);});
    child.once('close',(code,signal)=>{if(reason)kill('SIGKILL');cleanup();if(reason)reject(reason);else if(code===0)resolve();else reject(new Error(`${path.basename(command)} 退出：${signal??code}`));});
  });
}
