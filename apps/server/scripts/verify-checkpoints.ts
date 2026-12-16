import {auditCheckpoints} from '../src/pi/checkpoint-sources.js';

const file=process.argv[2];
if(!file){
  console.error('用法: ./apps/server/node_modules/.bin/tsx apps/server/scripts/verify-checkpoints.ts <原生会话.jsonl>');
  process.exitCode=1;
}else{
  try{
    const checkpoints=await auditCheckpoints(file);
    const verified=checkpoints.filter(c=>c.archive).length;
    console.log(JSON.stringify({verified,unverified:checkpoints.length-verified,checkpoints},null,2));
    if(!verified||verified!==checkpoints.length)process.exitCode=2;
  }catch(error){
    console.error(error instanceof Error?error.message:'归档校验失败');
    process.exitCode=1;
  }
}
