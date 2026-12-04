"use client";
import * as React from 'react';
import {api} from '@/lib/api';
import {startPolling} from '@/lib/polling';
import type {GraphFull} from '@/lib/graph-browse';

export function useGraphFull(taskID:string,active:boolean,refresh=0){
 const [graph,setGraph]=React.useState<GraphFull>(),[error,setError]=React.useState(''),[busy,setBusy]=React.useState(false);
 React.useEffect(()=>{
  let disposed=false,current:GraphFull|undefined;
  setGraph(undefined);setError('');setBusy(false);
  if(!active)return;
  const poller=startPolling(async signal=>{
   setBusy(true);
   try{
    const reply=await api.graphFull(taskID,current?.revision,signal);
    if(!disposed&&!signal.aborted){if(!reply.unchanged){current=reply;setGraph(reply);}setError('');}
   }catch(e){if(!disposed&&(!signal.aborted||signal.reason?.message?.includes('超时'))){setError(e instanceof Error?e.message:'探索图读取失败');}}
   finally{if(!disposed)setBusy(false);}
  },20000);
  return()=>{disposed=true;poller.stop();};
 },[taskID,active,refresh]);
 return {graph,error,busy};
}
