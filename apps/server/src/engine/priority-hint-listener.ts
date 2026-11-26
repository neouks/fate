import pg from 'pg';
import type {Database} from '../db/index.js';

export const PRIORITY_HINT_CHANNEL='fate_priority_hint';

/** NOTIFY is commit-ordered latency acceleration, never the durable inbox.
 * A dedicated connection avoids occupying the shared query pool. */
export class PriorityHintListener {
 private client?:pg.Client;
 private connecting?:Promise<void>;
 private retry?:ReturnType<typeof setTimeout>;
 private closed=false;
 constructor(private db:Database,private notify:(taskID:number)=>void){}
 start():Promise<void>{
  if(this.closed)return Promise.resolve();
  if(this.connecting)return this.connecting;
  if(this.client)return Promise.resolve();
  const connect=async()=>{
   const client=new pg.Client({...((this.db.pool as pg.Pool & {options:pg.PoolConfig}).options),application_name:'fate-priority-hints',connectionTimeoutMillis:5000});
   this.client=client;
   const retry=()=>{
    if(this.client!==client)return;
    this.client=undefined;void client.end().catch(()=>{});
    if(!this.closed&&!this.retry){this.retry=setTimeout(()=>{this.retry=undefined;void this.start();},1000);this.retry.unref();}
   };
   client.on('error',retry);client.on('end',retry);
   client.on('notification',event=>{
    if(this.closed||event.channel!==PRIORITY_HINT_CHANNEL)return;
    const id=Number(event.payload);if(Number.isSafeInteger(id)&&id>0)this.notify(id);
   });
   try{await client.connect();if(!this.closed)await client.query(`LISTEN ${PRIORITY_HINT_CHANNEL}`);}
   catch{retry();} // Durable polling covers disconnects and unavailable LISTEN.
  };
  this.connecting=connect().finally(()=>{this.connecting=undefined;});return this.connecting;
 }
 async close(){
  this.closed=true;clearTimeout(this.retry);await this.connecting;
  const client=this.client;this.client=undefined;await client?.end().catch(()=>{});
 }
}
