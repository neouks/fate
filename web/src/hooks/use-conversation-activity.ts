"use client";
import {notifyTurnSummaries} from '@/lib/turn-summary';
import * as React from 'react';
import { openActivityStream } from '@/lib/activity-event-source';
import { api, sseUrl } from '@/lib/api';
import { preserveTranscriptPosition } from '@/lib/transcript-scroll';
import type { Activity } from '@/lib/types';
import { mergeConversationActivities, withLiveStreams, type StreamSnapshot } from '@/lib/conversation-turns';

export function useConversationActivity(id:number|null){
  const [scope,setScope]=React.useState(id);
  const [records,setRecords]=React.useState<Activity[]>([]);
  const [streams,setStreams]=React.useState<StreamSnapshot[]>([]);
  const [status,setStatus]=React.useState('idle');
  const [interactiveRun,setInteractiveRun]=React.useState<string|null>(null);
  const [connected,setConnected]=React.useState(false);
  const [error,setError]=React.useState('');
  const [hasMore,setHasMore]=React.useState(false);
  const [loading,setLoading]=React.useState(false);
  const [historyFailed,setHistoryFailed]=React.useState(false);
  const [historyAttempt,setHistoryAttempt]=React.useState(0);
  const generation=React.useRef(0);
  const currentID=React.useRef(id);currentID.current=id;
  React.useEffect(()=>{
    const token=++generation.current;let alive=true;let transport:ReturnType<typeof openActivityStream>|undefined;
    setScope(id);setInteractiveRun(null);setRecords([]);setStreams([]);setStatus('idle');setConnected(false);setError('');setHasMore(false);setHistoryFailed(false);setLoading(id!==null);
    if(!id)return;
    let batch: Activity[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (!alive || !batch.length) return;
      const incoming = batch;
      batch = [];
      setRecords(rows => mergeConversationActivities(rows, incoming));
    };
    void api.conversationHistory(id).then(history=>{
      if(!alive)return;
      setRecords(rows=>mergeConversationActivities(history.items,rows));setHasMore(history.hasMore);
      setStatus(history.status ?? (history.running?'running':'idle'));
      setInteractiveRun(history.interactive_run_id ?? null);
      let cursor=history.cursor;
      transport=openActivityStream(()=>sseUrl(`/api/conversations/${id}/messages/stream?since=${cursor}`),es=>{
        es.onmessage = e => {
          if (!alive) return;
          try {
            const item = JSON.parse(e.data) as Activity;
            cursor = Math.max(cursor, item.seq);
            batch.push(item);
            if (batch.length >= 100) flush();
            else timer ??= setTimeout(flush, 40);
          } catch { /* replay repairs malformed frames */ }
        };
        es.addEventListener('turn_summary', e => {
          if (!alive) return;
          try { notifyTurnSummaries(`conversation:${id}`, JSON.parse((e as MessageEvent).data)); }
          catch { /* history repairs */ }
        });
        es.addEventListener('streams', e => {
          if (!alive) return;
          try {
            const { items } = JSON.parse((e as MessageEvent).data);
            if (!Array.isArray(items)) throw new Error();
            // Commit finalized messages before their transient snapshots disappear.
            flush();
            setStreams(items);
          } catch {
            transport?.close();
            setError('实时消息格式错误，请重新打开会话');
          }
        });
        es.addEventListener('run_status', e => {
          if (!alive) return;
          flush();
          const data = JSON.parse((e as MessageEvent).data);
          setStatus(data.status);
          setInteractiveRun(data.interactive_run_id ?? null);
          if (data.error) setError(data.error);
        });
        es.addEventListener('access_revoked', () => {
          if (!alive) return;
          alive = false;
          generation.current++;
          clearTimeout(timer);
          batch = [];
          setLoading(false);
          setHasMore(false);
          setInteractiveRun(null);
          setConnected(false);
          setRecords([]);
          setStreams([]);
          setError('会话已删除或当前授权已撤销');
          setStatus('idle');
          transport?.close();
        });
      },value=>{if(alive)setConnected(value);});
    }).catch(e=>{if(alive){setError(e.message);setHistoryFailed(true);}}).finally(()=>{if(alive&&generation.current===token)setLoading(false);});
    return()=>{alive=false;clearTimeout(timer);transport?.close();};
  },[id,historyAttempt]);
  const loadEarlier=React.useCallback(async(viewport?:HTMLElement|null)=>{
    if(!id||loading||!hasMore)return;
    const restore=preserveTranscriptPosition(viewport??null);
    const token=generation.current;setLoading(true);
    try{const r=await api.conversationHistory(id,records.find(a=>a.seq>0)?.seq??0);if(token!==generation.current)return;setRecords(rows=>mergeConversationActivities(rows,r.items));setHasMore(r.hasMore);}
    catch(e){if(token===generation.current)setError((e as Error).message);}
    finally{if(token===generation.current)setLoading(false);restore();}
  },[id,loading,hasMore,records]);
  const sameScope=scope===id;
  const items=React.useMemo(()=>withLiveStreams(records,streams),[records,streams]);
  return {interactiveRun:sameScope&&status==='running'?interactiveRun:null,records:sameScope?records:[],items:sameScope?items:[],status:sameScope?status:'idle',setStatus:(value:string)=>{if(currentID.current===id)setStatus(value);},connected:sameScope&&connected,error:sameScope?error:'',hasMore:sameScope&&hasMore,loading:!sameScope||loading,loadEarlier,
    historyFailed:sameScope&&historyFailed,retryHistory:()=>setHistoryAttempt(attempt=>attempt+1),
    add:(a:Activity)=>{if(currentID.current===id)setRecords(rows=>mergeConversationActivities(rows,[a]));},
    removePending:(requestID:string)=>{if(currentID.current===id)setRecords(rows=>rows.filter(a=>!(a.seq<0&&a.turn_id===requestID)));},
    reconcile:(items:Activity[])=>{if(currentID.current===id)setRecords(rows=>mergeConversationActivities(rows,items));},
    running:sameScope&&['queued','pending','running','stopping','waiting_for_executor'].includes(status)};
}
