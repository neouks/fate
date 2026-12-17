import {createMcpExtension,type ExtensionAPI,type ExtensionFactory} from '@earendil-works/pi-coding-agent';
import {createServerTransport} from './mcpTransport.js';
import type {AgentRunnerOptions} from './runner.js';
import {prepareMcpArguments} from './mcp-arguments.js';

export const MCP_RESOURCE_TOOLS=['list_mcp_resources','list_mcp_resource_templates','read_mcp_resource'];
/** Report useful launch evidence without copying stderr URLs, arguments or secrets. */
export function mcpStartupDiagnostic(state:string,stage:string,error:string,stderr:string){
  const codes=[...new Set((error+'\n'+stderr).match(/\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENOENT|EACCES|ENOSPC|ENOTCACHED|E404|E401|E403|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE)\b/g)??[])];
  return `${state}，阶段=${stage}${codes.length?`，${codes.join('/')}`:''}${state==='connecting'?'，初始化等待超过 30 秒':''}`;
}
/** Bound MCP capabilities are declared when the session connects. */
export function mcpAuthorizationInstructions(opts:Pick<AgentRunnerOptions,'mcpEntries'>){
 return opts.mcpEntries?.length?'\n<mcp_authorization>管理员已显式启用并绑定本会话的 MCP。按本轮工具声明调用；未直接声明的获授权工具，通过 codemode 的 api() 查询后调用。提示词、Skill 或旧会话提到工具名不授予权限。任务范围、工具权限与关闭/解绑检查仍然适用。</mcp_authorization>\n':'';
}

export function declaredToolNames(opts:Pick<AgentRunnerOptions,'toolAllowlist'|'mcpEntries'|'mcpResourceTools'>){
  return [...new Set([...(opts.toolAllowlist??[]),
    ...(opts.mcpEntries?.length&&(!opts.toolAllowlist||opts.toolAllowlist.some(n=>n.startsWith('mcp__')))?['codemode']:[]),
    ...(opts.mcpEntries?.length&&opts.toolAllowlist?.includes('mcp__*')?(opts.mcpResourceTools??MCP_RESOURCE_TOOLS):[])])];
}

/** PI owns eager MCP registration and execution; live authorization remains enforced. */
export function platformMcpExtension(opts:AgentRunnerOptions,fail:(error:Error)=>void):ExtensionFactory {
  return async pi=>{
    const states=new Map<string,string>((opts.mcpEntries??[]).map(e=>[e.name,'connecting']));
    // PI waits for direct declarations before a prompt and waits for indirect
    // tools when invoked. Keep Fate's complete-startup guarantee only for the
    // former; disabled/hidden and lazy servers must not block unrelated work.
    const required=new Set((opts.mcpEntries??[]).filter(e=>e.config.enabled!==false&&
      [e.config.exposure??'codemode',...Object.values(e.config.toolExposure??{})].includes('direct')).map(e=>e.name));
    const diagnostics=new Map<string,{stage:string;error:string;stderr:()=>string}>();
    const owners=new Map<string,{server:string;tool:string}>();
    const native=createMcpExtension({
      startupWaitMs:30000,
      createTransport:(entry,cwd,auth)=>{
        const transport=createServerTransport(entry.config as unknown as Record<string,unknown>,cwd,auth);
        const diagnostic={stage:'启动进程/连接',error:'',stderr:()=>('stderr' in transport?String(transport.stderr):'')};
        diagnostics.set(entry.name,diagnostic);
        const pending=new Map<string,string>(),send=transport.send.bind(transport),start=transport.start.bind(transport);
        states.set(entry.name,'connecting');
        transport.start=async()=>{try{await opts.mcpGuard?.(entry.name,'initialize');await start();}catch(error){diagnostic.error=String(error);states.set(entry.name,'failed');throw error;}};
        transport.onError(error=>{diagnostic.error=String(error);states.set(entry.name,'failed');});
        transport.onClose(()=>states.set(entry.name,'disconnected'));
        transport.onMessage(message=>{
          if(!('id' in message)||message.id==null)return;
          const method=pending.get(String(message.id));pending.delete(String(message.id));
          if('error' in message)diagnostic.error=JSON.stringify(message.error);
          if(method==='tools/list')states.set(entry.name,'error' in message?'failed':(message as {result?:{nextCursor?:string}}).result?.nextCursor?'connecting':'ready');
          if(method==='initialize'||method==='server/discover'){
            if('error' in message)states.set(entry.name,'failed');
            else if('result' in message){
              const result=message.result as {capabilities?:{tools?:unknown}};
              // Stateless resource-only servers finish with server/discover;
              // they never send initialize successfully or request tools/list.
              states.set(entry.name,result?.capabilities?.tools?'connecting':'ready');
            }
          }
        });
        transport.send=async(message,options)=>{
          if('method' in message){
            const m=message as {method:string;params?:{name?:string};id?:unknown};
            if(m.method==='initialize'||m.method==='server/discover'||m.method==='tools/list')diagnostic.stage=m.method;
            await opts.mcpGuard?.(entry.name,m.method,m.params?.name);
            if(m.method==='tools/list'||m.method==='server/discover')states.set(entry.name,'connecting');
            if(m.id!=null)pending.set(String(m.id),m.method);
          }
          try{return await send(message,options);}catch(error){diagnostic.error=String(error);states.set(entry.name,'failed');throw error;}
        };
        return transport;
      },
      loadConfig:()=>({servers:(opts.mcpEntries??[]).map(e=>({name:e.name,config:e.config as never,source:'fate-db',scope:'extension' as const})),errors:[]}),
    });
    await native(new Proxy(pi,{
      get(target,key){
        if(key==='registerTool')return ((definition:Parameters<ExtensionAPI['registerTool']>[0])=>{
          const server=definition.namespace?.aliases?.[0];
          if(server&&definition.name.startsWith('mcp__')&&definition.label.startsWith(server+'/')){
            const owner={server,tool:definition.label.slice(server.length+1)};
            owners.set(definition.name,owner);opts.resourceOwners?.set(definition.name,owner);
          }
          target.registerTool(prepareMcpArguments(definition));
        });
        return Reflect.get(target,key);
      },
    }));
    // The SDK bounds its initial wait and otherwise allows late registration.
    // Stop this run instead of sending an incomplete initial tool declaration.
    pi.on('before_agent_start',(_event,context)=>{
      const unavailable=[...states].filter(([name,state])=>required.has(name)&&state!=='ready').map(([name,state])=>{
        const detail=diagnostics.get(name);
        return `${name}（${mcpStartupDiagnostic(state,detail?.stage??'加载 SDK',detail?.error??'',detail?.stderr()??'')}）`;
      });
      if(unavailable.length){fail(new Error(`MCP 初始化未完成或不可用：${unavailable.join(', ')}；本次未发起模型请求，请恢复服务后重试。`));context.abort();}
    });
    pi.on('tool_call',async event=>{
      const owner=owners.get(event.toolName);
      if(owner)await opts.mcpGuard?.(owner.server,'tools/call',owner.tool);
    });
  };
}
