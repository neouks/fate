/** Small per-route cache: concurrent readers share work, failures are never cached. */
export function createReadCache<T>(ttlMs:number,maxEntries=8,now=Date.now){
 const entries=new Map<string,{value?:T;expires:number;pending?:Promise<T>}>();
 return (key:string,read:()=>Promise<T>):Promise<T>=>{
  let entry=entries.get(key);
  if(entry?.pending)return entry.pending;
  if(entry&&entry.expires>now()){
   entries.delete(key);
   entries.set(key,entry);
   return Promise.resolve(entry.value!);
  }
  if(!entry)entry={expires:0};
  entry.value=undefined;
  entry.expires=0;
  entries.delete(key);
  entries.set(key,entry);
  const current=entry;
  const pending=Promise.resolve().then(read).then(value=>{
   current.value=value;current.expires=now()+ttlMs;return value;
  }).finally(()=>{
   current.pending=undefined;
   if(!current.expires)entries.delete(key);
   for(const [old,item] of entries){if(entries.size<=maxEntries)break;if(!item.pending)entries.delete(old);}
  });
  current.pending=pending;
  return pending;
 };
}
