import {existsSync,readFileSync,writeFileSync,unlinkSync,linkSync,mkdirSync} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

/** Lock the shared Fate home before modifying build or dependency directories. */
export function acquireDeploymentLock(home) {
  mkdirSync(home,{recursive:true});
  const lock=path.join(home,'.local-deployment.lock');
  const owner=JSON.stringify({pid:process.pid,token:randomUUID()});
  const temporary=`${lock}.${process.pid}.${randomUUID()}`;
  writeFileSync(temporary,owner,{flag:'wx',mode:0o600});
  try {
    for(let attempt=0;attempt<2;attempt++){
      try {linkSync(temporary,lock);break;}
      catch(error){
        if(error.code!=='EEXIST')throw error;
        const previous=readFileSync(lock,'utf8');
        let pid;try{pid=JSON.parse(previous).pid;}catch{throw new Error(`部署锁损坏，请确认没有部署进程后检查：${lock}`);}
        if(!Number.isInteger(pid)||pid<=0)throw new Error(`部署锁无效：${lock}`);
        let alive=true;try{process.kill(pid,0);}catch(check){if(check.code==='ESRCH')alive=false;}
        if(alive||attempt===1)throw new Error(`已有本地部署或服务正在使用此目录（PID ${pid}），请先结束该进程后重试。`);
        if(readFileSync(lock,'utf8')===previous)unlinkSync(lock);
      }
    }
  }finally{unlinkSync(temporary);}
  const release=()=>{if(existsSync(lock)&&readFileSync(lock,'utf8')===owner)unlinkSync(lock);process.removeListener('exit',release);};
  process.once('exit',release);
  return release;
}
