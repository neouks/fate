"use client";
import * as React from "react";
import {toast} from "sonner";
import {http} from "@/lib/api";
import type {Finding,FindingReproduction,FindingReproductionDetail,FindingStepImage} from "@/lib/types";
import {Card,CardHeader,CardTitle,CardDescription,CardContent} from "@/components/ui/card";
import {Button} from "@/components/ui/button";
import {Alert,AlertDescription} from "@/components/ui/alert";
import {Input} from "@/components/ui/input";
import {Badge} from "@/components/ui/badge";
import {Select,SelectContent,SelectGroup,SelectItem,SelectTrigger,SelectValue} from "@/components/ui/select";
import {Textarea} from "@/components/ui/textarea";
import {Field,FieldGroup,FieldLabel} from "@/components/ui/field";
import {Markdown} from "@/components/markdown";
import {FindingTraffic,TrafficPacketActions} from "@/components/finding-traffic";

export function FindingReproductionPanel({finding,contextTask,readOnly,onChanged,workspace}:{finding:Finding;contextTask?:string;readOnly:boolean;onChanged:()=>void;workspace?:boolean}){
 const base=`/exploration/findings/${finding.finding_id}`,q=contextTask?`?context_task=${encodeURIComponent(contextTask)}`:"";
 const [data,setData]=React.useState<FindingReproductionDetail>(),[error,setError]=React.useState("");
 const [busy,setBusy]=React.useState(false),[editing,setEditing]=React.useState(false);
 const [draft,setDraft]=React.useState<FindingReproduction>(),[description,setDescription]=React.useState(""),[impact,setImpact]=React.useState(""),[remediation,setRemediation]=React.useState("");
 const load=React.useCallback(async()=>{const value=await http<FindingReproductionDetail>(base+"/reproduction"+q);setData(value);return value;},[base,q]);
 React.useEffect(()=>{let active=true;http<FindingReproductionDetail>(base+"/reproduction"+q).then(v=>{if(active)setData(v);}).catch(e=>{if(active)setError(e.message);});return()=>{active=false;};},[base,q,finding.report_evidence_version,finding.evidence_version]);
 const running=data?.job?.status==="running"||data?.job?.status==="queued";
 React.useEffect(()=>{if(!running)return;let active=true;let timer:ReturnType<typeof setTimeout>;const poll=async()=>{try{const v=await http<FindingReproductionDetail>(base+"/reproduction"+q);if(active){setData(v);if(v.job?.status==="running"||v.job?.status==="queued")timer=setTimeout(poll,1500);else onChanged();}}catch(e){if(active)setError((e as Error).message);}};timer=setTimeout(poll,1500);return()=>{active=false;clearTimeout(timer);};},[running,base,q,onChanged]);
 async function act(fn:()=>Promise<unknown>){setBusy(true);try{await fn();await load();setError("");onChanged();}catch(e){toast.error((e as Error).message);}finally{setBusy(false);}}
 const repro=data?data.reproduction:finding.reproduction;
 const traffic=data?.traffic??[];
 const task=finding.source_task_id??finding.task_id??contextTask;
 const stepIssues=new Map(data?.report_issues?.map(issue=>[issue.step_id,issue.reason]));
 const jobStatus=data?.job?.status;
 const sections=data?.report_sections??finding.report_sections;
 const descriptionText=sections?.description||finding.summary||"暂无描述。";
 const discovery=([["vulnerability","漏洞发现思路"],["asset","资产发现思路"]] as const).map(([key,label])=>{
  const value=sections?.discovery?.[key];
  return value?.trim()?<section className="task-finding-section" key={key}><h2>{label}</h2><p>{value}</p></section>:null;
 });
 const openEditor=()=>{setDraft(structuredClone(repro??{entry_point:"",prerequisites:[],steps:[],provenance:""}));setDescription(sections?.description??finding.summary);setImpact(sections?.impact.join("\n")??"");setRemediation(sections?.remediation.join("\n")??"");setEditing(true);};
 const actions=!readOnly&&<div className="flex flex-wrap gap-2"><Button variant="outline" disabled={busy||running} onClick={()=>void act(()=>http(base+"/analyze"+q,{method:"POST"}))}>{finding.report?.trim() || sections ? "重新生成报告" : "生成报告"}</Button><Button variant="outline" disabled={busy||running||!data} onClick={openEditor}>编辑过程与说明</Button></div>;
 const sectionList=(values: string[]) => <ul className="list-inside list-disc">{values.map((value,i)=><li key={i}>{value}</li>)}</ul>;
 const contents=<>

 {error&&<Alert><AlertDescription>{error}<Button variant="ghost" onClick={()=>void act(load)}>重试</Button></AlertDescription></Alert>}
 {data?.job&&<Alert><AlertDescription>{({queued:"排队等待 Reporter",running:"Reporter 正在读取证据、整理报告并保存",completed:"完整报告已保存",incomplete:"已保存待补证稿",stale:"报告依据已更新",failed:"报告整理失败，请查看原因后重新生成",stopped:"报告整理已停止"} as Record<string,string>)[jobStatus??""]??"正在准备报告"}{data.job.error&&`：${data.job.error}`}</AlertDescription></Alert>}
 {stepIssues.has(null)&&<Alert><AlertDescription>{stepIssues.get(null)}</AlertDescription></Alert>}
 {data&&task&&<FindingTraffic key={base+q} base={base} contextTask={contextTask} task={task} bindings={traffic}
  used={new Set(repro?.steps.flatMap(step=>step.traffic_id?[step.traffic_id]:[])??[])}
  version={data.evidence_version} readOnly={readOnly} busy={busy||running||editing} mutate={act}/>}
 {editing&&draft&&<FieldGroup><Field><FieldLabel>漏洞说明</FieldLabel><Textarea value={description} onChange={e=>setDescription(e.target.value)}/></Field><Field><FieldLabel>入口</FieldLabel><Input value={draft.entry_point} onChange={e=>setDraft({...draft,entry_point:e.target.value})}/></Field><Field><FieldLabel>前置条件（每行一项）</FieldLabel><Textarea value={draft.prerequisites.join("\n")} onChange={e=>setDraft({...draft,prerequisites:e.target.value.split("\n")})}/></Field>
 {draft.steps.map((step,i)=><FieldGroup key={step.id}><Badge variant="secondary">步骤 {i+1}</Badge>{([['action','做了什么'],['expected','实际结果说明'],['proves','证明什么']] as const).map(([key,label])=><Field key={key}><FieldLabel>{label}</FieldLabel><Textarea value={step[key]??""} onChange={e=>setDraft({...draft,steps:draft.steps.map(s=>s.id===step.id?{...s,[key]:e.target.value}:s)})}/></Field>)}{(traffic.length>0||step.traffic_id)&&<Field>
 <FieldLabel>步骤报文</FieldLabel>
 <Select value={step.traffic_id??"none"} onValueChange={id=>{
  setDraft({...draft,steps:draft.steps.map(item=>item.id!==step.id?item:{
   id:item.id,action:item.action,expected:item.expected,proves:item.proves,request:"",response:"",
   ...(id==="none"?{}:{traffic_id:id}),
  })});
 }}>
  <SelectTrigger className="max-w-full" aria-label={"步骤 "+(i+1)+"的报文"}><SelectValue/></SelectTrigger>
  <SelectContent position="popper"><SelectGroup>
   <SelectItem value="none">未关联流量</SelectItem>
   {step.traffic_id&&!traffic.some(binding=>binding.snapshot_id===step.traffic_id)&&<SelectItem value={step.traffic_id}>关联流量当前不可用</SelectItem>}
   {traffic.map(binding=><SelectItem key={binding.snapshot_id} value={binding.snapshot_id}>
    {binding.snapshot.method} {binding.snapshot.url} · {binding.snapshot.status}
   </SelectItem>)}
  </SelectGroup></SelectContent>
 </Select>
 </Field>}<div className="flex gap-2"><Button variant="outline" disabled={i===0} onClick={()=>{const steps=[...draft.steps];[steps[i-1],steps[i]]=[steps[i]!,steps[i-1]!];setDraft({...draft,steps});}}>上移步骤</Button><Button variant="outline" onClick={()=>setDraft({...draft,steps:draft.steps.filter(s=>s.id!==step.id)})}>删除步骤</Button></div></FieldGroup>)}
 <Button variant="outline" size="sm" className="self-start" onClick={()=>setDraft({...draft,steps:[...draft.steps,{
  id:"manual-"+Array.from(crypto.getRandomValues(new Uint32Array(2)),value=>value.toString(16)).join("-"),
  action:"",request:"",response:"",expected:"",proves:"",
 }]})}>添加步骤</Button>
 <Field><FieldLabel>具体影响（每行一项）</FieldLabel><Textarea value={impact} onChange={e=>setImpact(e.target.value)}/></Field><Field><FieldLabel>修复建议（每行一项）</FieldLabel><Textarea value={remediation} onChange={e=>setRemediation(e.target.value)}/></Field><div className="flex gap-2"><Button disabled={busy} onClick={()=>void act(async()=>{await http(base+"/reproduction"+q,{method:"PATCH",body:JSON.stringify({report_revision:data!.report_revision,evidence_version:data!.evidence_version,reproduction:draft,report_sections:{description,impact:impact.split("\n").filter(Boolean),remediation:remediation.split("\n").filter(Boolean)}})});setEditing(false);})}>保存</Button><Button variant="ghost" onClick={()=>setEditing(false)}>取消</Button></div></FieldGroup>}
 {!workspace&&<><Markdown text={descriptionText}/>{discovery}</>}
 {!sections&&finding.report?.trim()&&<Markdown text={finding.report}/>}
 {repro?<><p>入口：{repro.entry_point||"未记录"}</p>{repro.prerequisites.length>0&&<ul className="list-inside list-disc">{repro.prerequisites.map((p,i)=><li key={i}>{p}</li>)}</ul>}
 {repro.steps.map((step,i)=><React.Fragment key={step.id}><p>{i+1}. {step.action||"验证"}</p>{step.expected&&<p>{step.expected}</p>}{step.proves&&<p>{step.proves}</p>}
 {stepIssues.has(step.id)&&<Alert><AlertDescription>{stepIssues.get(step.id)}</AlertDescription></Alert>}
 {step.packet_note&&step.packet_note!==stepIssues.get(step.id)&&<p className="text-sm text-muted-foreground">{step.packet_note}</p>}
 <Packet label="请求 / 命令" value={step.request} partial={step.truncated||stepIssues.has(step.id)||step.packet_download}/>
 <Packet label="响应 / 输出" value={step.response} partial={step.truncated||stepIssues.has(step.id)||step.packet_download}/>
 {step.traffic_id&&task&&<TrafficPacketActions task={task} id={step.traffic_id}/>}
 <Images images={data?.images.filter(im=>im.step_id===step.id)??[]} base={base} q={q} disabled={busy||readOnly} mutate={fn=>act(fn)}/>
 </React.Fragment>)}{!sections?.discovery&&repro.provenance&&<p>发现来源：{repro.provenance}</p>}</>:<Alert><AlertDescription>尚未整理复现过程。{readOnly ? "" : "可按需调用 Reporter 整理已保存的证据。"}</AlertDescription></Alert>}
 <Images images={data?.images.filter(im=>!im.step_id||!repro?.steps.some(s=>s.id===im.step_id))??[]} base={base} q={q} disabled={busy||readOnly} mutate={fn=>act(fn)}/>
 {!workspace&&sections?.impact.length ? <><h3>具体影响</h3>{sectionList(sections.impact)}</> : null}
 {!workspace&&sections?.remediation.length ? <><h3>修复建议</h3>{sectionList(sections.remediation)}</> : null}
 </>;
 if (workspace) return <>
   <section className="task-finding-section"><h2>漏洞描述</h2><Markdown text={descriptionText}/></section>
   {discovery}
   {Boolean(sections?.impact.length)&&<section className="task-finding-section"><h2>影响</h2>{sectionList(sections!.impact)}</section>}
   <section className="task-finding-section"><h2>复现步骤</h2>{actions}<div className="flex min-w-0 flex-col gap-4">{contents}</div></section>
   {Boolean(sections?.remediation.length)&&<section className="task-finding-section"><h2>修复建议</h2>{sectionList(sections!.remediation)}</section>}
 </>;
 return <Card><CardHeader><div className="flex flex-wrap items-center justify-between gap-2"><CardTitle>漏洞报告</CardTitle>{actions}</div><CardDescription>按操作顺序说明复现过程，HTTP 报文保留请求行、状态行、Header 和 Body。</CardDescription></CardHeader><CardContent className="flex min-w-0 flex-col gap-4">{contents}</CardContent></Card>;
}
function Packet({label,value,partial}:{label:string;value:string;partial?:boolean}){return <><p>{label}{value&&partial&&"（节选）"}{!value&&"（原始证据缺失）"}</p>{value&&<pre className="min-w-0 overflow-x-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">{value}</pre>}</>;}
function Images({images,base,q,disabled,mutate}:{images:FindingStepImage[];base:string;q:string;disabled:boolean;mutate:(fn:()=>Promise<unknown>)=>Promise<void>}){
 if (!images.length) return null;
 return <div className="flex flex-col gap-2">
 {images.map(image=><figure className="flex flex-col gap-2" key={image.id}><EvidenceImage src={`/api${base}/images/${image.id}${q}`} caption={image.caption}/><Input aria-label="证据图注" disabled={disabled} defaultValue={image.caption} onBlur={e=>{if(e.target.value!==image.caption)void mutate(()=>http(base+`/images/${image.id}`+q,{method:"PATCH",body:JSON.stringify({caption:e.target.value})}));}}/>{!disabled&&<div className="flex gap-2"><Button variant="ghost" onClick={()=>void mutate(()=>http(base+`/images/${image.id}`+q,{method:"DELETE"}))}>删除截图</Button><Button variant="ghost" onClick={()=>void mutate(()=>http(base+`/images/${image.id}`+q,{method:"PATCH",body:JSON.stringify({position:Math.max(0,image.position-1)})}))}>前移截图</Button></div>}</figure>)}
 </div>;
}
function EvidenceImage({src,caption}:{src:string;caption:string}){
 const [url,setURL]=React.useState("");React.useEffect(()=>{const controller=new AbortController();let object="";fetch(src,{headers:{"X-Series-Token":localStorage.getItem("series_token")??""},signal:controller.signal}).then(async r=>{if(!r.ok)throw new Error("图片不可用");return r.blob();}).then(blob=>{if(controller.signal.aborted)return;object=URL.createObjectURL(blob);setURL(object);}).catch(()=>{});return()=>{controller.abort();if(object)URL.revokeObjectURL(object);};},[src]);
 return url?<img className="max-h-96 max-w-full self-start object-contain" src={url} alt={caption||"漏洞证据截图"}/>:<p>截图加载中或不可用</p>;
}
