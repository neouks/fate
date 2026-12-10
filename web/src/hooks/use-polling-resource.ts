"use client";
import {useCallback,useState} from 'react';
import {http} from '@/lib/api';
import {useVisiblePoll} from './use-visible-poll';

/** Independent panels render as soon as ready; obsolete requests are cancelled. */
export function usePollingResource<T>(path:string|null,interval=15_000){
 const [state,setState]=useState<{path:string;data?:T;signature?:string;error?:string}>();
 const read=useCallback(async(signal:AbortSignal)=>{
  if(!path)return;
  try{
   const data=await http<T>(path,{signal:AbortSignal.any([signal,AbortSignal.timeout(30_000)])});
   if(signal.aborted)return;
   const signature=JSON.stringify(data);
   setState(old=>old?.path===path&&old.signature===signature&&!old.error?old:{path,data,signature});
  }catch(error){
   if(!signal.aborted)setState(old=>({...(old?.path===path?old:{}),path,error:error instanceof Error?error.message:'读取失败'}));
  }
 },[path]);
 useVisiblePoll(read,interval);
 const current=state?.path===path?state:undefined;
 return {data:current?.data,error:current?.error,loading:!!path&&!current?.data&&!current?.error};
}
