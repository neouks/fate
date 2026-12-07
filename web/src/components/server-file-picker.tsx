"use client";

import * as React from "react";
import {FolderIcon, FileIcon, ArrowUpIcon} from "lucide-react";
import {SettingsPanelDialog as Dialog} from "@/components/system-settings/panel-scope";
import {DialogContent,DialogHeader,DialogTitle,DialogDescription} from "@/components/ui/dialog";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Field,FieldLabel} from "@/components/ui/field";
import {api} from "@/lib/api";

type Listing = Awaited<ReturnType<typeof api.toolFiles>>;

export function ServerFilePicker({value,onSelect,disabled}:{value:string;onSelect:(path:string)=>void;disabled?:boolean}) {
  const [open,setOpen]=React.useState(false);
  const [listing,setListing]=React.useState<Listing|null>(null);
  const [directory,setDirectory]=React.useState("");
  const [busy,setBusy]=React.useState(false);
  const [error,setError]=React.useState("");
  const [selected,setSelected]=React.useState("");
  const request=React.useRef<AbortController|null>(null);
  const selectedButton=React.useRef<HTMLButtonElement|null>(null);
  const load=React.useCallback(async (dir:string,offset=0)=>{
    request.current?.abort();
    const controller=new AbortController();request.current=controller;
    setBusy(true);setError("");
    if(!offset){setSelected("");setListing(null);}
    try {
      const result=await api.toolFiles(dir,offset,controller.signal);
      if(controller.signal.aborted)return;
      setListing(previous=>offset&&previous?.directory===result.directory
        ? {...result,selected_file:previous.selected_file,entries:[...previous.entries,...result.entries]} : result);
      setDirectory(result.directory);
      if(!offset)setSelected(result.selected_file?.path??"");
    }catch(e){if(!controller.signal.aborted)setError((e as Error).message);}
    finally{if(!controller.signal.aborted)setBusy(false);}
  },[]);
  React.useEffect(()=>{
    if(open) {
      setListing(null);
      setDirectory(value);
      void load(value);
    }
    return ()=>request.current?.abort();
  },[open,value,load]);
  React.useEffect(()=>{selectedButton.current?.scrollIntoView({block:"nearest"});},[selected]);
  const entries=listing?.selected_file&&!listing.entries.some(entry=>entry.path===listing.selected_file!.path)
    ? [listing.selected_file,...listing.entries] : listing?.entries;

  return <>
    <Button type="button" variant="outline" disabled={disabled} onClick={()=>setOpen(true)}>
      <FolderIcon data-icon="inline-start" />选择文件
    </Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>选择工具文件</DialogTitle>
          <DialogDescription>浏览运行 Fate 的服务器文件，选择后保存绝对路径；不会上传或复制文件。</DialogDescription>
        </DialogHeader>
        <Field>
          <FieldLabel htmlFor="tool-file-directory">目录或文件绝对路径</FieldLabel>
          <div className="flex gap-2">
            <Input id="tool-file-directory" disabled={busy} value={directory} placeholder="粘贴完整文件路径可直接定位并选中" onChange={e=>{setDirectory(e.target.value);setSelected("");}}
              onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();void load(directory);}}} />
            <Button type="button" disabled={busy} onClick={()=>void load(directory)}>打开</Button>
          </div>
        </Field>
        <div className="flex gap-2">
          <Button type="button" variant="outline" disabled={busy||!listing?.parent} onClick={()=>void load(listing!.parent!)}>
            <ArrowUpIcon data-icon="inline-start" />上级目录
          </Button>
          <Button type="button" variant="outline" disabled={busy} onClick={()=>void load("")}>主目录</Button>
        </div>
        {error&&<p role="alert" className="text-destructive">{error}</p>}
        <div className="flex max-h-72 min-h-32 flex-col gap-1 overflow-auto rounded-md border p-2" aria-busy={busy}>
          {entries?.map(entry=><Button key={entry.path} ref={selected===entry.path?selectedButton:undefined} type="button" variant={selected===entry.path?"secondary":"ghost"}
            className="justify-start" disabled={busy} aria-pressed={entry.kind==='file'?selected===entry.path:undefined}
            onClick={()=>entry.kind==='directory'?void load(entry.path):setSelected(entry.path)}>
            {entry.kind==='directory'?<FolderIcon data-icon="inline-start" />:<FileIcon data-icon="inline-start" />}
            <span className="truncate" title={entry.name}>{entry.name}</span>
          </Button>)}
          {busy&&<p role="status">正在读取目录…</p>}
          {!busy&&listing?.entries.length===0&&<p className="text-muted-foreground">此目录没有可选择的文件或子目录。</p>}
          {listing?.next_offset!=null&&<Button type="button" variant="outline" disabled={busy}
            onClick={()=>void load(listing.directory,listing.next_offset!)}>加载更多</Button>}
        </div>
        {selected&&<p className="break-all text-sm">已选择：{selected}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={()=>setOpen(false)}>取消</Button>
          <Button type="button" disabled={busy||!selected} onClick={()=>{onSelect(selected);setOpen(false);}}>使用此文件</Button>
        </div>
      </DialogContent>
    </Dialog>
  </>;
}
