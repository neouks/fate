"use client";

import * as React from "react";

import { BookOpen, FolderOpen, Pencil, Plus, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { DictionaryEditor } from "@/components/dictionary-editor";
import { DictionaryTransfer } from "@/components/dictionary-transfer";
import { DictionaryUsage } from "@/components/dictionary-usage";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { http } from "@/lib/api";

interface Dictionary {
  id: number;
  name: string;
  category_id: number | null;
  category: string | null;
  entry_count: number;
}
interface Category {
  id: number;
  name: string;
  dictionary_count: number;
}
interface Form {
  name: string;
  categoryID: number | null;
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export default function DictionariesPage() {
  const [items, setItems] = React.useState<Dictionary[]>([]),
    [categories, setCategories] = React.useState<Category[]>([]);
  const [selectedID, setSelectedID] = React.useState<number | null>(null),
    [pendingSelection, setPendingSelection] = React.useState<number | null>(null);
  const [contentDirty, setContentDirty] = React.useState(false),
    [contentBusy, setContentBusy] = React.useState(false);
  const [editorVersion, setEditorVersion] = React.useState(0),
    [collapsed, setCollapsed] = React.useState<string[]>([]);
  const [categoryFilter, setCategoryFilter] = React.useState("all"),
    [search, setSearch] = React.useState("");
  const [loading, setLoading] = React.useState(true),
    [busy, setBusy] = React.useState(false);
  const [form, setForm] = React.useState<Form>({ name: "", categoryID: null }),
    [formOpen, setFormOpen] = React.useState(false);
  const [editingID, setEditingID] = React.useState<number | null>(null),
    [deleteTarget, setDeleteTarget] = React.useState<Dictionary | null>(null);
  const [categoryOpen, setCategoryOpen] = React.useState(false),
    [categoryDraft, setCategoryDraft] = React.useState("");
  const [categoryEditingID, setCategoryEditingID] = React.useState<number | null>(null),
    [newCategoryName, setNewCategoryName] = React.useState("");
  const [deleteCategory, setDeleteCategory] = React.useState<Category | null>(null);
  const selected = items.find((item) => item.id === selectedID) ?? null;
  const locked = busy || contentBusy || contentDirty;
  const reload = React.useCallback(async () => {
    const [dictionaries, groups] = await Promise.all([
      http<{ items: Dictionary[] }>("/dictionaries"),
      http<{ items: Category[] }>("/dictionary-categories"),
    ]);
    setItems(dictionaries.items);
    setCategories(groups.items);
    setSelectedID((current) =>
      dictionaries.items.some((item) => item.id === current) ? current : (dictionaries.items[0]?.id ?? null),
    );
  }, []);
  React.useEffect(() => {
    reload()
      .catch((e) => toast.error(message(e)))
      .finally(() => setLoading(false));
  }, [reload]);
  const filtered = items.filter(
    (item) =>
      !search || [item.name, item.category ?? ""].some((value) => value.toLowerCase().includes(search.toLowerCase())),
  );
  const groups = [{ id: null as number | null, name: "未分类" }, ...categories].filter(
    (group) => categoryFilter === "all" || categoryFilter === (group.id === null ? "none" : String(group.id)),
  );
  function openForm(dictionary?: Dictionary, categoryID: number | null = null) {
    setEditingID(dictionary?.id ?? null);
    setForm(dictionary ? { name: dictionary.name, categoryID: dictionary.category_id } : { name: "", categoryID });
    setNewCategoryName("");
    setFormOpen(true);
  }
  async function saveForm() {
    if (busy || !form.name.trim()) return;
    setBusy(true);
    try {
      const result = await http<{ id: number }>(editingID === null ? "/dictionaries" : `/dictionaries/${editingID}`, {
        method: editingID === null ? "POST" : "PATCH",
        body: JSON.stringify({ name: form.name.trim(), category_id: form.categoryID }),
      });
      await reload();
      setSelectedID(result.id);
      setFormOpen(false);
      toast.success(editingID === null ? "字典已创建" : "字典已更新");
    } catch (e) {
      toast.error(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function createCategory(name: string, selectInForm = false) {
    if (busy || !name.trim()) return;
    setBusy(true);
    try {
      const result = await http<{ id: number }>("/dictionary-categories", {
        method: "POST",
        body: JSON.stringify({ name: name.trim() }),
      });
      await reload();
      if (selectInForm) {
        setForm((value) => ({ ...value, categoryID: result.id }));
        setNewCategoryName("");
      } else {
        setCategoryDraft("");
        setCategoryEditingID(null);
      }
      toast.success("分类已创建");
    } catch (e) {
      toast.error(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function saveCategory() {
    if (categoryEditingID === null) {
      await createCategory(categoryDraft);
      return;
    }
    if (busy || !categoryDraft.trim()) return;
    setBusy(true);
    try {
      await http(`/dictionary-categories/${categoryEditingID}`, {
        method: "PATCH",
        body: JSON.stringify({ name: categoryDraft.trim() }),
      });
      await reload();
      setCategoryEditingID(null);
      setCategoryDraft("");
      toast.success("分类已更新");
    } catch (e) {
      toast.error(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function removeCategory() {
    if (!deleteCategory || busy) return;
    setBusy(true);
    try {
      await http(`/dictionary-categories/${deleteCategory.id}`, { method: "DELETE" });
      if (form.categoryID === deleteCategory.id) setForm((value) => ({ ...value, categoryID: null }));
      if (categoryFilter === String(deleteCategory.id)) setCategoryFilter("all");
      if (categoryEditingID === deleteCategory.id) {
        setCategoryEditingID(null);
        setCategoryDraft("");
      }
      await reload();
      setDeleteCategory(null);
      toast.success("分类已删除");
    } catch (e) {
      toast.error(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function removeDictionary() {
    if (!deleteTarget || busy) return;
    setBusy(true);
    try {
      await http(`/dictionaries/${deleteTarget.id}`, { method: "DELETE" });
      setDeleteTarget(null);
      await reload();
      toast.success("字典已删除");
    } catch (e) {
      toast.error(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-4">
        <div>
          <h1 className="flex items-center gap-2 font-semibold text-xl">
            <BookOpen className="size-5" />
            字典
          </h1>
          <p className="text-muted-foreground text-sm">按分类管理字典与引用记录</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <DictionaryTransfer
            disabled={locked}
            categories={categories}
            onImported={async () => {
              await reload();
              setEditorVersion((n) => n + 1);
            }}
          />
          <Button variant="outline" disabled={busy} onClick={() => setCategoryOpen(true)}>
            <FolderOpen data-icon="inline-start" />
            分类管理
          </Button>
          <Button disabled={locked} onClick={() => openForm()}>
            <Plus data-icon="inline-start" />
            新建字典
          </Button>
        </div>
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[minmax(250px,310px)_minmax(0,1fr)]">
        <aside className="flex min-h-0 flex-col border-b md:border-r md:border-b-0">
          <div className="flex flex-col gap-3 border-b p-4">
            <div className="relative">
              <Search className="absolute top-2.5 left-3 size-4 text-muted-foreground" />
              <Input
                aria-label="搜索字典"
                placeholder="搜索名称或分类"
                className="pl-9"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <Select value={categoryFilter} onValueChange={setCategoryFilter}>
              <SelectTrigger aria-label="按分类筛选">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="all">全部分类</SelectItem>
                  <SelectItem value="none">未分类</SelectItem>
                  {categories.map((category) => (
                    <SelectItem key={category.id} value={String(category.id)}>
                      {category.name}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <p className="text-muted-foreground text-xs">
              {categories.length} 个分类 · {items.length} 个字典
            </p>
          </div>
          <div className="max-h-80 overflow-y-auto md:max-h-none md:flex-1">
            {loading ? (
              <p className="p-4 text-muted-foreground text-sm">加载中…</p>
            ) : (
              <Accordion
                type="multiple"
                value={groups.map((group) => String(group.id)).filter((key) => !collapsed.includes(key) || !!search)}
                onValueChange={(values) =>
                  setCollapsed(groups.map((group) => String(group.id)).filter((key) => !values.includes(key)))
                }
              >
                {groups.map((group) => {
                  const dictionaries = filtered.filter((item) => item.category_id === group.id);
                  if (search && !dictionaries.length) return null;
                  return (
                    <AccordionItem key={String(group.id)} value={String(group.id)}>
                      <AccordionTrigger className="px-4">
                        <span className="flex min-w-0 items-center gap-2">
                          <FolderOpen className="size-4 shrink-0" />
                          <span className="truncate" title={group.name}>
                            {group.name}
                          </span>
                          <Badge variant="secondary">{dictionaries.length}</Badge>
                        </span>
                      </AccordionTrigger>
                      <AccordionContent className="h-auto px-2 pb-3">
                        {dictionaries.map((item) => (
                          <Button
                            key={item.id}
                            variant={selectedID === item.id ? "secondary" : "ghost"}
                            disabled={contentBusy || busy}
                            onClick={() => {
                              if (item.id === selectedID) return;
                              if (contentDirty) setPendingSelection(item.id);
                              else setSelectedID(item.id);
                            }}
                            className="mb-1 h-auto w-full justify-between gap-2 px-3 py-2 text-left"
                          >
                            <span className="min-w-0 truncate" title={item.name}>
                              {item.name}
                            </span>
                            <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                              {item.entry_count}
                            </span>
                          </Button>
                        ))}
                        <Button
                          variant="ghost"
                          size="sm"
                          className="mt-1 w-full justify-start"
                          disabled={locked}
                          onClick={() => openForm(undefined, group.id)}
                        >
                          <Plus data-icon="inline-start" />
                          添加字典
                        </Button>
                      </AccordionContent>
                    </AccordionItem>
                  );
                })}
              </Accordion>
            )}
            {!loading && search && !groups.some((group) => filtered.some((item) => item.category_id === group.id)) && (
              <p className="p-4 text-muted-foreground text-sm">暂无匹配字典</p>
            )}
          </div>
        </aside>
        <main className="min-w-0 overflow-y-auto">
          {!selected ? (
            <div className="flex min-h-64 items-center justify-center text-muted-foreground text-sm">
              选择一个字典，或创建新字典
            </div>
          ) : (
            <div className="mx-auto flex max-w-5xl flex-col gap-5 p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="break-words font-semibold text-lg">{selected.name}</h2>
                  <div className="mt-2">
                    <Badge variant="outline">{selected.category ?? "未分类"}</Badge>
                  </div>
                </div>
                <div className="flex gap-1">
                  <Button
                    variant="outline"
                    size="icon"
                    aria-label="编辑字典"
                    disabled={locked}
                    onClick={() => openForm(selected)}
                  >
                    <Pencil />
                  </Button>
                  <Button
                    variant="outline"
                    size="icon"
                    aria-label="删除字典"
                    disabled={locked}
                    onClick={() => setDeleteTarget(selected)}
                  >
                    <Trash2 />
                  </Button>
                </div>
              </div>
              <Tabs key={selected.id} defaultValue="content">
                <TabsList>
                  <TabsTrigger value="content">字典内容</TabsTrigger>
                  <TabsTrigger value="usage">引用记录</TabsTrigger>
                </TabsList>
                <TabsContent value="content" forceMount className="data-[state=inactive]:hidden">
                  <DictionaryEditor
                    key={`${selected.id}-${editorVersion}`}
                    id={selected.id}
                    name={selected.name}
                    onSaved={reload}
                    onDirtyChange={setContentDirty}
                    onBusyChange={setContentBusy}
                  />
                </TabsContent>
                <TabsContent value="usage">
                  <DictionaryUsage id={selected.id} />
                </TabsContent>
              </Tabs>
            </div>
          )}
        </main>
      </div>
      <Dialog
        open={formOpen}
        onOpenChange={(value) => {
          if (!busy) setFormOpen(value);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingID ? "编辑字典" : "新建字典"}</DialogTitle>
            <DialogDescription>设置名称和分类，同一分类内名称唯一。</DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-2">
            <Field>
              <FieldLabel htmlFor="dictionary-name">名称</FieldLabel>
              <Input
                id="dictionary-name"
                value={form.name}
                disabled={busy}
                maxLength={120}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="dictionary-category">分类</FieldLabel>
              <Select
                disabled={busy}
                value={form.categoryID === null ? "none" : String(form.categoryID)}
                onValueChange={(value) => setForm({ ...form, categoryID: value === "none" ? null : Number(value) })}
              >
                <SelectTrigger id="dictionary-category">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="none">未分类</SelectItem>
                    {categories.map((category) => (
                      <SelectItem key={category.id} value={String(category.id)}>
                        {category.name}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="dictionary-new-category">快速创建分类</FieldLabel>
              <div className="flex gap-2">
                <Input
                  id="dictionary-new-category"
                  placeholder="新分类名称"
                  value={newCategoryName}
                  maxLength={80}
                  disabled={busy}
                  onChange={(e) => setNewCategoryName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void createCategory(newCategoryName, true);
                    }
                  }}
                />
                <Button
                  variant="outline"
                  disabled={busy || !newCategoryName.trim()}
                  onClick={() => createCategory(newCategoryName, true)}
                >
                  创建并选中
                </Button>
              </div>
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setFormOpen(false)}>
              取消
            </Button>
            <Button disabled={busy || !form.name.trim()} onClick={saveForm}>
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={categoryOpen}
        onOpenChange={(value) => {
          if (!busy) setCategoryOpen(value);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>字典分类管理</DialogTitle>
            <DialogDescription>删除分类后，字典移入未分类；如存在同名冲突，请先重命名或移动。</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="category-name">
                {categoryEditingID === null ? "新分类名称" : "重命名分类"}
              </FieldLabel>
              <div className="flex gap-2">
                <Input
                  id="category-name"
                  value={categoryDraft}
                  maxLength={80}
                  disabled={busy}
                  onChange={(e) => setCategoryDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void saveCategory();
                    }
                  }}
                />
                <Button disabled={busy || !categoryDraft.trim()} onClick={saveCategory}>
                  {categoryEditingID === null ? "创建" : "保存"}
                </Button>
              </div>
            </Field>
          </FieldGroup>
          {categoryEditingID !== null && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                setCategoryEditingID(null);
                setCategoryDraft("");
              }}
            >
              取消重命名
            </Button>
          )}
          <div className="max-h-72 overflow-y-auto rounded-md border">
            {!categories.length ? (
              <p className="p-5 text-center text-muted-foreground text-sm">暂无分类</p>
            ) : (
              categories.map((category) => (
                <div
                  key={category.id}
                  className="flex items-center justify-between gap-2 border-b px-3 py-2 last:border-b-0"
                >
                  <span className="min-w-0 truncate text-sm" title={category.name}>
                    {category.name} · {category.dictionary_count}
                  </span>
                  <div className="flex shrink-0 gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`重命名${category.name}`}
                      disabled={busy}
                      onClick={() => {
                        setCategoryEditingID(category.id);
                        setCategoryDraft(category.name);
                      }}
                    >
                      <Pencil />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`删除${category.name}`}
                      disabled={busy}
                      onClick={() => setDeleteCategory(category)}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </div>
              ))
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setCategoryOpen(false)}>
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={pendingSelection !== null}
        onOpenChange={(open) => {
          if (!open) setPendingSelection(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>放弃未保存的修改？</AlertDialogTitle>
            <AlertDialogDescription>切换字典会丢弃当前编辑，可以先保存或下载当前编辑内容。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>继续编辑</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setSelectedID(pendingSelection);
                setPendingSelection(null);
              }}
            >
              放弃并切换
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Dialog
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open && !busy) setDeleteTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>删除字典</DialogTitle>
            <DialogDescription>将永久删除「{deleteTarget?.name}」及其所有条目。</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={busy} onClick={removeDictionary}>
              删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!deleteCategory}
        onOpenChange={(open) => {
          if (!open && !busy) setDeleteCategory(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>删除分类</DialogTitle>
            <DialogDescription>删除「{deleteCategory?.name}」后，相关字典将移入未分类，内容会保留。</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setDeleteCategory(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={busy} onClick={removeCategory}>
              删除分类
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
