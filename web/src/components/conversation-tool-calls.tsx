"use client";

import * as React from "react";
import { RefreshCw, Wrench } from "lucide-react";
import { ActivityBody, ActivityContentProvider } from "@/components/activity-body";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Empty, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import type { ToolCall, ToolCallPage } from "@/lib/tool-calls";
import type { Activity } from "@/lib/types";

const types = { builtin: "内置工具", custom: "自定义工具", mcp: "MCP", unknown: "未知 / 已移除" };
const statuses = { success: "成功", failed: "失败", running: "运行中", missing: "缺失回执 / 参数" };

function CallDetails({call}: {call:ToolCall}) {
  return <div className="grid min-w-0 gap-4 border-t p-3 md:grid-cols-2">
    {([['调用参数',call.use_id,'tool_use'],['返回结果',call.result_id,'tool_result']] as const).map(([label,id,kind])=>
      <section key={label} className="min-w-0" aria-label={label}>
        <h3 className="mb-2 font-medium">{label}</h3>
        {id ? <div className="max-h-80 overflow-auto rounded-md bg-muted p-3 text-xs">
          <ActivityBody key={id} copy step={{seq:id,kind,tool:call.name,summary:'',worker:'assistant',ts:call.created_at} satisfies Activity}
            render={text=><pre className="whitespace-pre-wrap break-all">{text}</pre>}/>
        </div> : <p className="text-muted-foreground">{kind==='tool_result'&&call.status==='running'?'等待工具返回…':'没有对应记录'}</p>}
      </section>)}
  </div>;
}

export type ToolCallTarget = {conversationId:number} | {taskId:string;session:string};
export function SessionToolCallList({target,revision,enabled=true,embedded=false}: {target:ToolCallTarget;revision:string;enabled?:boolean;embedded?:boolean}) {
  const conversationId='conversationId' in target?target.conversationId:undefined;
  const taskId='taskId' in target?target.taskId:undefined;
  const session='session' in target?target.session:undefined;
  const [query,setQuery]=React.useState('');
  const [filters,setFilters]=React.useState({q:'',type:'',status:''});
  const [cursors,setCursors]=React.useState(['']);
  const [page,setPage]=React.useState<ToolCallPage|null>(null);
  const [busy,setBusy]=React.useState(true);
  const [error,setError]=React.useState('');
  const [expanded,setExpanded]=React.useState<number|null>(null);
  const [refresh,reload]=React.useReducer(n=>n+1,0);
  const [seen,setSeen]=React.useState(revision);
  const cursor=cursors.at(-1)!;
  const snapshot=React.useRef(0);
  React.useEffect(()=>{
    if(!enabled)return;
    const controller=new AbortController();setBusy(true);setError('');setPage(null);setExpanded(null);
    const query={...filters,cursor:cursor||(snapshot.current?`${snapshot.current}:0`:'')};
    const request=conversationId!==undefined?api.conversationToolCalls(conversationId,query,controller.signal):api.taskToolCalls(taskId!,session!,query,controller.signal);
    request.then(value=>{
      if(!controller.signal.aborted){snapshot.current=value.snapshot_cursor;setPage(value);}
    }).catch(e=>{if(!controller.signal.aborted)setError(e.message);})
      .finally(()=>{if(!controller.signal.aborted)setBusy(false);});
    return ()=>controller.abort();
  },[conversationId,taskId,session,filters,cursor,refresh,enabled]);
  const changeFilter=(key:'type'|'status',value:string)=>{snapshot.current=0;setFilters(f=>({...f,[key]:value==='all'?'':value}));setCursors(['']);};
  const refreshPage=()=>{snapshot.current=0;setCursors(['']);setSeen(revision);reload();};
  return <ActivityContentProvider conversationId={conversationId} taskId={taskId} toolSession={session}>
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden">
      <form className="flex shrink-0 flex-wrap gap-2" role="search" aria-label="搜索工具调用" onSubmit={e=>{
        e.preventDefault();snapshot.current=0;setFilters(f=>({...f,q:query.trim()}));setCursors(['']);
      }}>
        <Input className="min-w-48 flex-1" aria-label="工具调用关键词" placeholder="搜索工具名、完整参数或返回结果" maxLength={200} value={query} onChange={e=>setQuery(e.target.value)}/>
        <Button type="submit" variant="outline">搜索</Button>
        <Select value={filters.type||'all'} onValueChange={v=>changeFilter('type',v)}>
          <SelectTrigger aria-label="工具类型" className="w-40"><SelectValue/></SelectTrigger>
          <SelectContent><SelectGroup><SelectItem value="all">全部类型</SelectItem>
            {Object.entries(types).map(([key,label])=><SelectItem key={key} value={key}>{label}</SelectItem>)}
          </SelectGroup></SelectContent>
        </Select>
        <Select value={filters.status||'all'} onValueChange={v=>changeFilter('status',v)}>
          <SelectTrigger aria-label="调用状态" className="w-44"><SelectValue/></SelectTrigger>
          <SelectContent><SelectGroup><SelectItem value="all">全部状态</SelectItem>
            {Object.entries(statuses).map(([key,label])=><SelectItem key={key} value={key}>{label}</SelectItem>)}
          </SelectGroup></SelectContent>
        </Select>
        <Button type="button" variant="outline" onClick={refreshPage}><RefreshCw data-icon="inline-start"/>刷新</Button>
      </form>
      {page?.read_only&&page.source_task_id&&<p className="text-xs text-muted-foreground">来源任务 #{page.source_task_id} · 只读历史</p>}
      {seen!==revision&&<Button variant="outline" onClick={refreshPage}>有新的运行记录，刷新查看</Button>}
      {error&&<Alert variant="destructive"><AlertDescription>{error}<Button variant="link" onClick={()=>reload()}>重试</Button></AlertDescription></Alert>}
      <div className={embedded?"min-h-0 flex-1 overflow-y-auto":"max-h-[55dvh] min-h-0 overflow-y-auto"} aria-label="工具调用列表" aria-busy={busy}>
        {busy?<div role="status" aria-label="加载工具调用" className="flex flex-col gap-2"><Skeleton className="h-16 w-full"/><Skeleton className="h-16 w-full"/></div>:
          page?.items.length ? <ul className="flex flex-col gap-2">{page.items.map(call=><li key={call.id} className="rounded-md border">
            <Button variant="ghost" className="h-auto w-full flex-col items-start gap-2 whitespace-normal p-3" aria-expanded={expanded===call.id} onClick={()=>setExpanded(expanded===call.id?null:call.id)}>
              <span className="flex w-full flex-wrap items-center gap-2">
                <span className="break-all font-mono">{call.name||'未命名工具'}</span>
                <Badge variant="outline">{types[call.type]}</Badge>
                <Badge variant={call.status==='failed'?'destructive':'secondary'}>{statuses[call.status]}</Badge>
                <span className="ml-auto text-xs text-muted-foreground">#{call.id} · {new Date(call.created_at).toLocaleString('zh-CN')}</span>
              </span>
              <span className="line-clamp-2 w-full break-all text-left text-xs text-muted-foreground">{call.preview}</span>
            </Button>
            {expanded===call.id&&<CallDetails call={call}/>}
          </li>)}</ul> : !error&&<Empty><EmptyHeader><EmptyTitle>没有匹配的工具调用</EmptyTitle></EmptyHeader></Empty>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">第 {cursors.length} 页 · 本页 {page?.items.length??0} 条 · 每页 25 条</span>
        <div className="flex gap-2">
          <Button variant="outline" disabled={busy||cursors.length===1} onClick={()=>setCursors(c=>c.slice(0,-1))}>上一页</Button>
          <Button variant="outline" disabled={busy||!page?.has_more} onClick={()=>setCursors(c=>[...c,page!.next_cursor])}>下一页</Button>
        </div>
      </div>
    </div>
  </ActivityContentProvider>;
}

export function ConversationToolCalls({conversationId,revision}: {conversationId:number|null;revision:string}) {
  const [open,setOpen]=React.useState(false);
  React.useEffect(()=>setOpen(false),[conversationId]);
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button variant="ghost" size="sm" title="工具调用" aria-label="工具调用" disabled={!conversationId}><Wrench data-icon="inline-start"/>工具调用</Button></DialogTrigger>
    <DialogContent className="flex flex-col overflow-hidden sm:max-w-5xl">
      <DialogHeader><DialogTitle>工具调用记录</DialogTitle>
        <DialogDescription>当前对话的全部调用，包括 Bash、read、write 和自定义工具。点击记录查看参数与结果；类型按当前工具注册表识别。</DialogDescription>
      </DialogHeader>
      {open&&conversationId&&<SessionToolCallList key={conversationId} target={{conversationId}} revision={revision}/>}
    </DialogContent>
  </Dialog>;
}
