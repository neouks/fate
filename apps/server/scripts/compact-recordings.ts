// Local maintenance, one task at a time. No model calls or scheduler startup.
// Example: node --import tsx scripts/compact-recordings.ts --task=42 [--apply] [--after=0] [--limit=200]
import {parseArgs} from 'node:util';
import pg from 'pg';
import {postgresDSN} from '../src/config/index.js';
import {Database} from '../src/db/index.js';
import {compactRecordings} from '../src/db/compact-recordings.js';

const {values}=parseArgs({options:{
  task:{type:'string'},after:{type:'string',default:'0'},limit:{type:'string',default:'200'},apply:{type:'boolean',default:false},
}});
const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,max:1,
  options:'-c statement_timeout=10000 -c lock_timeout=1500'+(values.apply?'':' -c default_transaction_read_only=on')}));
try{
  console.log(await compactRecordings(db,{taskID:Number(values.task),after:Number(values.after),limit:Number(values.limit),apply:values.apply}));
}finally{await db.close();}
