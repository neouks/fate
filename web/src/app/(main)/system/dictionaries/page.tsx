"use client";

import * as React from "react";
import { toast } from "sonner";
import { BookOpen, Download, FileUp, Pencil, Plus, Search, Tags, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { http } from "@/lib/api";
import { auth } from "@/lib/auth";
import { entryAwareFetch } from "@/lib/http-auth";

interface Dictionary {
  id: number;
  name: string;
  category_id: number | null;
  category: string | null;
  tags: string[];
  description: string;
  entry_count: number;
  updated_at: string;
}
interface DictionaryCategory { id: number; name: string; dictionary_count: number }
interface Entry { id: number; value: string; created_at: string }
interface EntryPage { items: Entry[]; total: number; offset: number }
interface Form { name: string; categoryID: number | null; tags: string; description: string }
const emptyForm: Form = {name:"",categoryID:null,tags:"",description:""};

function errorMessage(error: unknown) { return error instanceof Error ? error.message : String(error); }

export default function DictionariesPage() {
  const [items,setItems] = React.useState<Dictionary[]>([]);
  const [categories,setCategories] = React.useState<DictionaryCategory[]>([]);
  const [selectedID,setSelectedID] = React.useState<number|null>(null);
  const [entries,setEntries] = React.useState<EntryPage>({items:[],total:0,offset:0});
  const [categoryFilter,setCategoryFilter] = React.useState("all");
  const [tagFilter,setTagFilter] = React.useState("all");
  const [search,setSearch] = React.useState("");
  const [entrySearch,setEntrySearch] = React.useState("");
  const [loading,setLoading] = React.useState(true);
  const [busy,setBusy] = React.useState(false);
  const [form,setForm] = React.useState<Form>(emptyForm);
  const [editingID,setEditingID] = React.useState<number|null>(null);
  const [formOpen,setFormOpen] = React.useState(false);
  const [deleteTarget,setDeleteTarget] = React.useState<Dictionary|null>(null);
  const [categoryOpen,setCategoryOpen] = React.useState(false);
  const [categoryDraft,setCategoryDraft] = React.useState("");
  const [categoryEditingID,setCategoryEditingID] = React.useState<number|null>(null);
  const [newCategoryName,setNewCategoryName] = React.useState("");
  const [entryValue,setEntryValue] = React.useState("");
  const [editingEntry,setEditingEntry] = React.useState<Entry|null>(null);
  const [entryDialogOpen,setEntryDialogOpen] = React.useState(false);
  const fileInput = React.useRef<HTMLInputElement>(null);
  const selected = items.find(item=>item.id===selectedID)??null;

  const reload = React.useCallback(async () => {
    const [dictionaries,categoryResponse]=await Promise.all([
      http<{items:Dictionary[]}>("/dictionaries"),
      http<{items:DictionaryCategory[]}>("/dictionary-categories"),
    ]);
    setItems(dictionaries.items);
    setCategories(categoryResponse.items);
    setSelectedID(current=>current!==null&&dictionaries.items.some(item=>item.id===current)?current:dictionaries.items[0]?.id??null);
  },[]);
  React.useEffect(()=>{reload().catch(error=>toast.error(errorMessage(error))).finally(()=>setLoading(false));},[reload]);

  const loadEntries = React.useCallback(async (id:number,offset:number,query:string) => {
    const params=new URLSearchParams({offset:String(offset)});
    if(query)params.set("search",query);
    setEntries(await http<EntryPage>(`/dictionaries/${id}/entries?${params}`));
  },[]);
  React.useEffect(()=>{
    if(selectedID===null){setEntries({items:[],total:0,offset:0});return;}
    loadEntries(selectedID,0,entrySearch).catch(error=>toast.error(errorMessage(error)));
  },[selectedID,entrySearch,loadEntries]);

  const filtered=items.filter(item=>
    (categoryFilter==="all"||(categoryFilter==="none"&&item.category_id===null)||String(item.category_id)===categoryFilter)&&
    (tagFilter==="all"||item.tags.includes(tagFilter))&&
    (!search||[item.name,item.category??"",...item.tags].some(value=>value.toLowerCase().includes(search.toLowerCase()))));
  const tags=[...new Set(items.flatMap(item=>item.tags))];

  function openForm(dictionary?:Dictionary) {
    setEditingID(dictionary?.id??null);
    setForm(dictionary?{name:dictionary.name,categoryID:dictionary.category_id,tags:dictionary.tags.join(", "),description:dictionary.description}:emptyForm);
    setNewCategoryName("");
    setFormOpen(true);
  }
  async function saveForm() {
    if(!form.name.trim()){toast.error("请输入字典名称");return;}
    setBusy(true);
    try {
      const body=JSON.stringify({name:form.name.trim(),category_id:form.categoryID,
        tags:[...new Set(form.tags.split(/[,，]/).map(tag=>tag.trim()).filter(Boolean))],description:form.description.trim()});
      const result=await http<{id:number}>(editingID===null?"/dictionaries":`/dictionaries/${editingID}`,
        {method:editingID===null?"POST":"PATCH",body});
      await reload();setSelectedID(result.id);setFormOpen(false);
      toast.success(editingID===null?"字典已创建":"字典已更新");
    } catch(error){toast.error(errorMessage(error));} finally {setBusy(false);}
  }
  async function createCategory(name:string, selectInForm=false) {
    const trimmed=name.trim();
    if(!trimmed||busy)return;
    setBusy(true);
    try {
      const result=await http<{id:number;name:string}>("/dictionary-categories",{method:"POST",body:JSON.stringify({name:trimmed})});
      await reload();
      if(selectInForm){setForm(current=>({...current,categoryID:result.id}));setNewCategoryName("");}
      else {setCategoryDraft("");setCategoryEditingID(null);}
      toast.success("分类已创建");
    }catch(error){toast.error(errorMessage(error));}finally{setBusy(false);}
  }
  async function saveCategory(){
    if(busy)return;
    if(categoryEditingID===null){await createCategory(categoryDraft);return;}
    if(!categoryDraft.trim())return;
    setBusy(true);
    try {await http(`/dictionary-categories/${categoryEditingID}`,{method:"PATCH",body:JSON.stringify({name:categoryDraft.trim()})});
      await reload();setCategoryEditingID(null);setCategoryDraft("");toast.success("分类已更新");}
    catch(error){toast.error(errorMessage(error));}finally{setBusy(false);}
  }
  async function removeCategory(category:DictionaryCategory){
    if(!window.confirm(`删除分类「${category.name}」？相关字典将移入未分类。`))return;
    setBusy(true);
    try {await http(`/dictionary-categories/${category.id}`,{method:"DELETE"});
      if(form.categoryID===category.id)setForm(current=>({...current,categoryID:null}));
      if(categoryFilter===String(category.id))setCategoryFilter("all");
      if(categoryEditingID===category.id){setCategoryEditingID(null);setCategoryDraft("");}
      await reload();toast.success("分类已删除");}
    catch(error){toast.error(errorMessage(error));}finally{setBusy(false);}
  }
  async function removeDictionary() {
    if(!deleteTarget)return;
    setBusy(true);
    try {await http(`/dictionaries/${deleteTarget.id}`,{method:"DELETE"});setDeleteTarget(null);await reload();toast.success("字典已删除");}
    catch(error){toast.error(errorMessage(error));}finally{setBusy(false);}
  }
  function openEntry(entry?:Entry){setEditingEntry(entry??null);setEntryValue(entry?.value??"");setEntryDialogOpen(true);}
  async function saveEntry() {
    if(!selectedID||!entryValue||/[\r\n]/.test(entryValue)){toast.error("条目须为非空的单行文本");return;}
    setBusy(true);
    try {
      await http(`/dictionaries/${selectedID}/entries${editingEntry?`/${editingEntry.id}`:""}`,
        {method:editingEntry?"PATCH":"POST",body:JSON.stringify({value:entryValue})});
      setEntryDialogOpen(false);await Promise.all([reload(),loadEntries(selectedID,entries.offset,entrySearch)]);
      toast.success(editingEntry?"条目已更新":"条目已添加");
    }catch(error){toast.error(errorMessage(error));}finally{setBusy(false);}
  }
  async function removeEntry(entry:Entry){
    if(!selectedID||!window.confirm("删除此条目？"))return;
    try {await http(`/dictionaries/${selectedID}/entries/${entry.id}`,{method:"DELETE"});
      await Promise.all([reload(),loadEntries(selectedID,entries.offset,entrySearch)]);toast.success("条目已删除");}
    catch(error){toast.error(errorMessage(error));}
  }
  async function importFile(file:File){
    if(!selectedID)return;
    if(file.size>4*1024*1024){toast.error("单个 TXT 文件不得超过 4 MB");return;}
    setBusy(true);
    try {const content=await file.text();
      const result=await http<{total:number;inserted:number;duplicates:number}>(`/dictionaries/${selectedID}/import`,
        {method:"POST",body:JSON.stringify({content})});
      await Promise.all([reload(),loadEntries(selectedID,0,entrySearch)]);
      toast.success(`已导入 ${result.inserted} 条，跳过 ${result.duplicates} 条重复内容`);
    }catch(error){toast.error(errorMessage(error));}finally{setBusy(false);if(fileInput.current)fileInput.current.value="";}
  }
  async function exportFile(){
    if(!selected)return;
    try {const response=await entryAwareFetch(`/api/dictionaries/${selected.id}/export`,{headers:{"X-Fate-Token":auth.getToken()??""},cache:"no-store"});
      if(!response.ok)throw new Error(`导出失败 (${response.status})`);
      const url=URL.createObjectURL(await response.blob());const anchor=document.createElement("a");
      anchor.href=url;anchor.download=`${selected.name.replace(/[^\w\u4e00-\u9fff-]/g,"_")}.txt`;anchor.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch(error){toast.error(errorMessage(error));}
  }

  return <div className="flex min-h-0 flex-1 flex-col">
    <div className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-4">
      <div><h1 className="flex items-center gap-2 text-xl font-semibold"><BookOpen className="size-5"/>字典</h1>
        <p className="text-sm text-muted-foreground">测试字典</p></div>
      <div className="flex flex-wrap gap-2"><Button variant="outline" onClick={()=>setCategoryOpen(true)}><Tags/>分类管理</Button>
        <Button onClick={()=>openForm()}><Plus/>新建字典</Button></div>
    </div>
    <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[minmax(250px,310px)_minmax(0,1fr)]">
      <aside className="flex min-h-0 flex-col border-b md:border-b-0 md:border-r">
        <div className="space-y-3 border-b p-4">
          <div className="relative"><Search className="absolute left-3 top-2.5 size-4 text-muted-foreground"/>
            <Input aria-label="搜索字典" placeholder="搜索名称、分类或标签" className="pl-9" value={search} onChange={e=>setSearch(e.target.value)}/></div>
          <Select value={categoryFilter} onValueChange={value=>setCategoryFilter(value??"all")}>
            <SelectTrigger aria-label="按分类筛选"><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="all">全部分类</SelectItem><SelectItem value="none">未分类</SelectItem>{categories.map(category=><SelectItem key={category.id} value={String(category.id)}>{category.name}</SelectItem>)}</SelectGroup></SelectContent>
          </Select>
          {tags.length>0&&<Select value={tagFilter} onValueChange={value=>setTagFilter(value??"all")}>
            <SelectTrigger aria-label="按标签筛选"><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="all">全部标签</SelectItem>{tags.map(tag=><SelectItem key={tag} value={tag}>{tag}</SelectItem>)}</SelectGroup></SelectContent>
          </Select>}
          {(categories.length>0||tags.length>0)&&<p className="text-xs text-muted-foreground">{categories.length} 个分类 · {tags.length} 个标签</p>}
        </div>
        <div className="max-h-64 overflow-y-auto md:max-h-none md:flex-1">
          {loading?<p className="p-4 text-sm text-muted-foreground">加载中…</p>:filtered.length===0?<p className="p-4 text-sm text-muted-foreground">暂无匹配字典</p>:
            filtered.map(item=><button key={item.id} type="button" onClick={()=>{setSelectedID(item.id);setEntrySearch("");}}
              className={`flex w-full items-start justify-between gap-2 border-b px-4 py-3 text-left hover:bg-accent/50 ${selectedID===item.id?"bg-accent/70":""}`}>
              <span className="min-w-0"><span className="block truncate text-sm font-medium">{item.name}</span>
                <span className="text-xs text-muted-foreground">{item.category??"未分类"}</span></span>
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{item.entry_count}</span>
            </button>)}
        </div>
      </aside>
      <main className="min-w-0 overflow-y-auto">
        {!selected?<div className="flex h-full min-h-64 items-center justify-center text-sm text-muted-foreground">选择一个字典，或创建新字典</div>:
          <div className="mx-auto max-w-5xl space-y-5 p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0"><h2 className="break-words text-lg font-semibold">{selected.name}</h2>
                {selected.description&&<p className="mt-1 text-sm text-muted-foreground">{selected.description}</p>}
                <div className="mt-2 flex flex-wrap gap-1.5">{selected.category&&<Badge variant="outline">{selected.category}</Badge>}{selected.tags.map(tag=><Badge key={tag} variant="outline">{tag}</Badge>)}</div></div>
              <div className="flex gap-1"><Button variant="outline" size="icon" title="编辑字典" aria-label="编辑字典" onClick={()=>openForm(selected)}><Pencil/></Button>
                <Button variant="outline" size="icon" title="删除字典" aria-label="删除字典" onClick={()=>setDeleteTarget(selected)}><Trash2/></Button></div>
            </div>
            <div className="flex flex-wrap items-center gap-2 border-y py-3">
              <Button size="sm" onClick={()=>openEntry()}><Plus/>添加条目</Button>
              <input ref={fileInput} type="file" accept=".txt,text/plain" className="hidden" onChange={e=>{const file=e.target.files?.[0];if(file)void importFile(file);}}/>
              <Button size="sm" variant="outline" disabled={busy} onClick={()=>fileInput.current?.click()}><FileUp/>导入 TXT</Button>
              <Button size="sm" variant="outline" onClick={exportFile}><Download/>导出 TXT</Button>
              <span className="text-xs text-muted-foreground">每行一个条目，重复内容自动跳过</span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3"><div><h3 className="text-sm font-medium">条目</h3><p className="text-xs text-muted-foreground">共 {selected.entry_count} 条</p></div>
              <div className="relative w-full max-w-64"><Search className="absolute left-3 top-2.5 size-4 text-muted-foreground"/>
                <Input aria-label="搜索条目" placeholder="搜索条目" className="pl-9" value={entrySearch} onChange={e=>setEntrySearch(e.target.value)}/></div></div>
            <div className="overflow-hidden rounded-md border">
              {entries.items.length===0?<p className="p-8 text-center text-sm text-muted-foreground">暂无条目</p>:
                entries.items.map(entry=><div key={entry.id} className="flex items-center justify-between gap-3 border-b px-3 py-2 last:border-b-0">
                  <code className="min-w-0 break-all text-sm">{entry.value}</code>
                  <div className="flex shrink-0 gap-1"><Button size="icon" variant="ghost" title="编辑条目" aria-label="编辑条目" onClick={()=>openEntry(entry)}><Pencil/></Button>
                    <Button size="icon" variant="ghost" title="删除条目" aria-label="删除条目" onClick={()=>removeEntry(entry)}><Trash2/></Button></div></div>)}
            </div>
            {entries.total>100&&<div className="flex items-center justify-end gap-2 text-sm"><span className="text-muted-foreground">{entries.offset+1}-{Math.min(entries.offset+100,entries.total)} / {entries.total}</span>
              <Button variant="outline" size="sm" disabled={entries.offset===0} onClick={()=>loadEntries(selected.id,Math.max(0,entries.offset-100),entrySearch)}>上一页</Button>
              <Button variant="outline" size="sm" disabled={entries.offset+100>=entries.total} onClick={()=>loadEntries(selected.id,entries.offset+100,entrySearch)}>下一页</Button></div>}
          </div>}
      </main>
    </div>

    <Dialog open={formOpen} onOpenChange={setFormOpen}><DialogContent><DialogHeader><DialogTitle>{editingID?"编辑字典":"新建字典"}</DialogTitle><DialogDescription>设置字典名称、分类和标签。</DialogDescription></DialogHeader>
      <div className="grid gap-4 py-2"><div className="grid gap-2"><Label htmlFor="dictionary-name">名称</Label><Input id="dictionary-name" value={form.name} maxLength={120} onChange={e=>setForm({...form,name:e.target.value})}/></div>
        <div className="grid gap-2"><Label htmlFor="dictionary-category">分类</Label><Select value={form.categoryID===null?"none":String(form.categoryID)} onValueChange={value=>setForm({...form,categoryID:value==="none"?null:Number(value)})}><SelectTrigger id="dictionary-category"><SelectValue/></SelectTrigger><SelectContent><SelectGroup><SelectItem value="none">未分类</SelectItem>{categories.map(category=><SelectItem key={category.id} value={String(category.id)}>{category.name}</SelectItem>)}</SelectGroup></SelectContent></Select>
          <Input aria-label="新分类名称" placeholder="新分类名称" value={newCategoryName} maxLength={80} disabled={busy} onChange={e=>setNewCategoryName(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();void createCategory(newCategoryName,true);}}}/></div>
        <div className="grid gap-2"><Label htmlFor="dictionary-tags">标签</Label><Input id="dictionary-tags" placeholder="用逗号分隔" value={form.tags} onChange={e=>setForm({...form,tags:e.target.value})}/></div>
        <div className="grid gap-2"><Label htmlFor="dictionary-description">说明</Label><Textarea id="dictionary-description" value={form.description} maxLength={500} onChange={e=>setForm({...form,description:e.target.value})}/></div></div>
      <DialogFooter><Button variant="outline" onClick={()=>setFormOpen(false)}>取消</Button><Button disabled={busy} onClick={saveForm}>保存</Button></DialogFooter></DialogContent></Dialog>
    <Dialog open={categoryOpen} onOpenChange={setCategoryOpen}><DialogContent className="sm:max-w-lg"><DialogHeader><DialogTitle>字典分类管理</DialogTitle><DialogDescription>删除分类后，关联字典将移入未分类。</DialogDescription></DialogHeader>
      <div className="grid gap-3 py-2"><div className="flex gap-2"><Input aria-label="分类名称" placeholder="分类名称" value={categoryDraft} maxLength={80} disabled={busy} onChange={e=>setCategoryDraft(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();void saveCategory();}}}/>
        <Button disabled={busy||!categoryDraft.trim()} onClick={saveCategory}>{categoryEditingID===null?<Plus/>:<Pencil/>}{categoryEditingID===null?"创建":"保存"}</Button></div>
        {categoryEditingID!==null&&<Button variant="ghost" size="sm" className="justify-self-start" onClick={()=>{setCategoryEditingID(null);setCategoryDraft("");}}>新建分类</Button>}
        <div className="max-h-72 overflow-y-auto rounded-md border">{categories.length===0?<p className="p-5 text-center text-sm text-muted-foreground">暂无分类</p>:categories.map(category=><div key={category.id} className="flex items-center justify-between gap-2 border-b px-3 py-2 last:border-b-0"><span className="min-w-0 truncate text-sm">{category.name}<span className="ml-2 text-xs text-muted-foreground">{category.dictionary_count}</span></span>
          <div className="flex shrink-0 gap-1"><Button variant="ghost" size="icon" title="重命名分类" aria-label={`重命名${category.name}`} onClick={()=>{setCategoryEditingID(category.id);setCategoryDraft(category.name);}}><Pencil/></Button>
            <Button variant="ghost" size="icon" title="删除分类" aria-label={`删除${category.name}`} disabled={busy} onClick={()=>removeCategory(category)}><Trash2/></Button></div></div>)}</div></div>
      <DialogFooter><Button variant="outline" onClick={()=>setCategoryOpen(false)}>关闭</Button></DialogFooter></DialogContent></Dialog>
    <Dialog open={entryDialogOpen} onOpenChange={setEntryDialogOpen}><DialogContent><DialogHeader><DialogTitle>{editingEntry?"编辑条目":"添加条目"}</DialogTitle></DialogHeader>
      <div className="grid gap-2 py-2"><Label htmlFor="dictionary-entry">内容</Label><Input id="dictionary-entry" value={entryValue} onChange={e=>setEntryValue(e.target.value)}/></div>
      <DialogFooter><Button variant="outline" onClick={()=>setEntryDialogOpen(false)}>取消</Button><Button disabled={busy} onClick={saveEntry}>保存</Button></DialogFooter></DialogContent></Dialog>
    <Dialog open={!!deleteTarget} onOpenChange={open=>{if(!open)setDeleteTarget(null);}}><DialogContent><DialogHeader><DialogTitle>删除字典</DialogTitle><DialogDescription>将永久删除「{deleteTarget?.name}」及其所有条目。</DialogDescription></DialogHeader>
      <DialogFooter><Button variant="outline" onClick={()=>setDeleteTarget(null)}>取消</Button><Button variant="destructive" disabled={busy} onClick={removeDictionary}>删除</Button></DialogFooter></DialogContent></Dialog>
  </div>;
}
