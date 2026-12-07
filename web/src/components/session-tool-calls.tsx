"use client";
import * as React from 'react';
import {Tabs,TabsContent,TabsList,TabsTrigger} from '@/components/ui/tabs';
import {SessionToolCallList,type ToolCallTarget} from '@/components/conversation-tool-calls';

/** Keep the chat mounted so drafts, live subscriptions and scroll positions survive a tab switch. */
export function SessionToolCalls({target,revision,children,enabled=true}:{target:ToolCallTarget;revision:string;children:React.ReactNode;enabled?:boolean}){
 const [tab,setTab]=React.useState('chat');
 const [visited,setVisited]=React.useState(false);
 if(!enabled)return <>{children}</>;
 const key='taskId' in target?`task:${target.taskId}:${target.session}`:`conversation:${target.conversationId}`;
 return <Tabs value={tab} onValueChange={value=>{setTab(value);if(value==='tools')setVisited(true);}} className="min-h-0 min-w-0 flex-1 gap-0">
  <TabsList className="mx-3 my-2 shrink-0" aria-label="会话视图">
   <TabsTrigger value="chat">对话</TabsTrigger><TabsTrigger value="tools">工具调用</TabsTrigger>
  </TabsList>
  <TabsContent forceMount value="chat" className="flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden">{children}</TabsContent>
  <TabsContent forceMount value="tools" className="flex min-h-0 min-w-0 flex-1 flex-col px-3 pb-3 data-[state=inactive]:hidden">
   {visited&&<SessionToolCallList key={key} target={target} revision={revision} enabled={tab==='tools'} embedded/>}
  </TabsContent>
 </Tabs>;
}
