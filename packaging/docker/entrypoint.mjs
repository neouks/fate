import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomBytes} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync,cpSync,renameSync,readdirSync,rmSync} from 'node:fs';
import path from 'node:path';

const exec=promisify(execFile);
const root=process.env.FATE_VOLUME_DIR||'/data';
const data=process.env.FATE_DATA_DIR||path.join(root,'app');
const skills=process.env.FATE_SKILL_DIR||path.join(root,'skills');
const external=process.env.FATE_PG_DSN||process.env.SERIES_PG_DSN||splitPostgresConfig();
let database,application,stopping;
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function splitPostgresConfig(){
 const {FATE_EXTERNAL_PG_HOST:host,POSTGRES_USER:user,POSTGRES_PASSWORD:password,POSTGRES_DB:name}=process.env;
 if(!host)return;
 if(!user||!password||!name)throw new Error('外部 PostgreSQL 配置不完整');
 return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:5432/${encodeURIComponent(name)}?sslmode=disable`;
}
function start(command,args,env){
 const child=spawn(command,args,{env,stdio:'inherit'});
 child.done=new Promise(resolve=>{
  child.once('error',error=>{console.error(`[启动] ${command}: ${error.message}`);resolve(1);});
  child.once('exit',(code,signal)=>resolve(code??(signal?1:0)));
 });
 child.done.then(code=>{if(!stopping)void stop(code||1,`${command} 已退出`);});
 return child;
}
async function terminate(child,signal,timeout){
 if(!child||child.exitCode!==null||child.signalCode!==null)return;
 child.kill(signal);
 let timer;
 await Promise.race([child.done,new Promise(resolve=>{timer=setTimeout(()=>{console.error('[停止] 等待进程退出超时，强制停止');child.kill('SIGKILL');resolve();},timeout);})]);
 clearTimeout(timer);
 await child.done;
}
function stop(code,reason){
 if(stopping)return stopping;
 console.log(`[停止] ${reason}，先停止应用，再关闭数据库`);
 stopping=(async()=>{
  await terminate(application,'SIGTERM',60000);
  await terminate(database,'SIGINT',20000);
  process.exitCode=code;
 })();
 return stopping;
}
process.on('SIGTERM',()=>void stop(0,'收到停止请求'));
process.on('SIGINT',()=>void stop(0,'收到退出请求'));

async function main(){
 mkdirSync(root,{recursive:true});mkdirSync(data,{recursive:true});
 mkdirSync(skills,{recursive:true});
 const marker=path.join(skills,'.fate-default-skills-v1');
 const pending=path.join(skills,'.fate-default-skills-pending-v1');
 if(!existsSync(marker)){
  // The marker belongs with the mounted skills, including external-DB layouts.
  // Existing populated directories are user-managed; don't resurrect deletions.
  if(existsSync(pending)||(!existsSync(path.join(root,'.skills-initialized'))&&!readdirSync(skills).length)){
   writeFileSync(pending,'1\n',{mode:0o600});
   cpSync('/app/bundled-skills',skills,{recursive:true,force:false,errorOnExist:false});
  }
  writeFileSync(marker+'.tmp','1\n',{mode:0o600});renameSync(marker+'.tmp',marker);
  rmSync(pending,{force:true});
 }
 writeFileSync('/tmp/fate-db-contacted','1\n',{mode:0o600});
 let dsn=external;
 if(!external){
  const pgdata=path.join(root,'postgres');const passwordFile=path.join(root,'postgres-password');
  if(!existsSync(passwordFile)){
   if(existsSync(path.join(pgdata,'PG_VERSION')))throw new Error('已有数据库但缺少 postgres-password，请恢复同一数据卷的密码文件；不会重置数据库。');
   const temporary=passwordFile+'.tmp';
   writeFileSync(temporary,randomBytes(32).toString('hex')+'\n',{mode:0o600});
   renameSync(temporary,passwordFile);
  }
  const password=readFileSync(passwordFile,'utf8').trim();
  if(!password)throw new Error('postgres-password 为空，请恢复原密码文件。');
  dsn=`postgres://fate:${encodeURIComponent(password)}@127.0.0.1:5432/fate?sslmode=disable`;
  const env={...process.env,PGDATA:pgdata,POSTGRES_USER:'fate',POSTGRES_DB:'fate',POSTGRES_PASSWORD_FILE:passwordFile,POSTGRES_HOST_AUTH_METHOD:'scram-sha-256',POSTGRES_INITDB_ARGS:'--auth-host=scram-sha-256'};
  delete env.POSTGRES_PASSWORD;
  database=start('/usr/local/bin/docker-entrypoint.sh',['postgres','-c','listen_addresses=127.0.0.1','-c','port=5432'],env);
  console.log('[启动] 正在准备内置 PostgreSQL 数据库…');
 }else console.log('[启动] 使用外部 PostgreSQL，跳过内置数据库初始化。');
 console.log('[启动] 正在检查数据库连接…');
 const deadline=Date.now()+180000;
 while(!stopping){
  try{
   // Connection strings stay in the child environment, never the command line.
   const probe="const {Client}=require('/app/apps/server/node_modules/pg');const c=new Client({connectionString:process.env.FATE_STARTUP_PG_DSN,connectionTimeoutMillis:2500,query_timeout:2500});(async()=>{try{await c.connect();await c.query('SELECT 1')}catch{process.exitCode=1}finally{await c.end().catch(()=>{})}})()";
   await exec(process.execPath,['-e',probe],{env:{...process.env,FATE_STARTUP_PG_DSN:dsn},timeout:5000});
   break;
  }catch{
   if(Date.now()>deadline)throw new Error('数据库在 180 秒内未就绪，请检查数据库地址、凭据和服务状态；已有数据保持不变。');
   await pause(500);
  }
 }

 if(stopping)return;
 process.chdir(data);
 application=start(process.execPath,['/app/apps/server/dist/index.js','-addr','0.0.0.0:8787','-proxy','127.0.0.1:8788','-data',data],{...process.env,FATE_PG_DSN:dsn,FATE_SKILL_DIR:skills,FATE_STATIC_DIR:'/app/web-dist'});
 console.log('[启动] 数据已持久化到挂载目录，浏览器访问映射的 Web 端口即可完成首次设置。');
}
main().catch(async error=>{console.error(`[启动失败] ${error.message}`);await stop(1,'启动未完成');});
