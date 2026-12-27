"use client";

import * as React from "react";
import { FolderOpen, FolderPlus, GitBranch, ScrollText } from "lucide-react";
import { toast } from "sonner";
import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useVisiblePoll } from "@/hooks/use-visible-poll";
import { api } from "@/lib/api";
import type { Conversation, PiChatOptions } from "@/lib/types";

const modes = { native: "PI 原生", append: "追加提示词", custom: "自定义提示词" };

export function PiSystemPrompt({ id }: { id: number }) {
  const [result, setResult] = React.useState<Awaited<ReturnType<typeof api.piSystemPrompt>>>();
  const [error, setError] = React.useState("");
  const request = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => request.current?.abort(), []);

  async function load() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setError("");
    setResult(undefined);
    try {
      const data = await api.piSystemPrompt(id, controller.signal);
      if (!controller.signal.aborted) setResult(data);
    } catch (e) {
      if (!controller.signal.aborted) setError((e as Error).message || "读取系统提示词失败");
    }
  }

  return (
    <Dialog onOpenChange={(open) => {
      if (open) void load();
      else request.current?.abort();
    }}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="sm" title="查看当前系统提示词" aria-label="查看当前系统提示词">
          <ScrollText />
          系统提示词
        </Button>
      </DialogTrigger>
      <DialogContent className="min-w-0 grid-cols-[minmax(0,1fr)] sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>当前系统提示词</DialogTitle>
          <DialogDescription>
            {result ? `${modes[result.mode]} · ${result.source === "live" ? "当前回复使用的提示词" : "按当前会话配置生成的预览"}` : "独立 PI 对话"}
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <>
            <pre
              tabIndex={0}
              aria-label="系统提示词全文"
              className="max-h-[58dvh] overflow-auto rounded-lg border bg-muted/40 p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"
            >
              {result.prompt}
            </pre>
            <DialogFooter>
              <CopyButton text={result.prompt} label="复制全文" successMessage="已复制系统提示词" />
            </DialogFooter>
          </>
        ) : error ? (
          <div className="flex items-center justify-between gap-3">
            <p role="alert" className="break-all text-destructive">{error}</p>
            <Button size="sm" variant="outline" onClick={load}>重试</Button>
          </div>
        ) : (
          <div className="flex items-center justify-center gap-2 py-8 text-muted-foreground">
            <Spinner />正在读取提示词…
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function PiSettings({
  expanded = false,
  current,
  recent,
  created,
}: {
  expanded?: boolean;
  current?: Conversation;
  recent: string[];
  created: (row: Conversation) => void;
}) {
  const [open, setOpen] = React.useState(false);
  const [roots, setRoots] = React.useState<string[]>([]);
  const [opts, setOpts] = React.useState<PiChatOptions>({ mode: "native" });
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  React.useEffect(() => {
    if (!open) return;
    let active = true;
    setError("");
    setBusy(true);
    void Promise.all([api.piWorkspaceRoots(), current?.id ? api.conversationInfo(String(current.id)) : undefined])
      .then(([r, row]) => {
        if (active) {
          setRoots(r.roots);
          setOpts(row?.pi_options ?? { mode: "native" });
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [open, current?.id]);
  async function create() {
    setBusy(true);
    setError("");
    try {
      const row = await api.createConversation("pi", "新对话", current?.llm_profile_id, null, opts);
      setOpen(false);
      created(row);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        {current ? (
          <Button variant="ghost" size="sm" aria-label="会话设置" title={current.pi_options?.workspace ?? "会话设置"}>
            <FolderOpen />会话设置
          </Button>
        ) : (
          <Button variant="outline" size={expanded ? "default" : "icon"} aria-label="新建项目对话" title="新建项目对话，选择目录和提示词">
            <FolderPlus />{expanded && "新建项目对话"}
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{current ? "PI 会话设置" : "新建 PI 对话"}</DialogTitle>
          <DialogDescription>
            {current ? "调整后将创建新对话，当前会话和工作目录保持不变。" : "默认使用独立目录和 PI 自带的系统提示词。"}
          </DialogDescription>
        </DialogHeader>
        <FieldGroup inert={busy}>
          <Field>
            <FieldLabel htmlFor="pi-workspace">工作目录</FieldLabel>
            <Input
              id="pi-workspace"
              list="pi-recent"
              placeholder="留空使用独立目录"
              value={opts.workspace ?? ""}
              onChange={(e) => setOpts({ ...opts, workspace: e.target.value || undefined, context: false })}
            />
            <datalist id="pi-recent">
              {recent.map((path) => (
                <option key={path} value={path} />
              ))}
            </datalist>
            <FieldDescription className="break-all">
              请填服务所在电脑的项目路径。可用目录为 {roots.join("、") || "独立目录"}。分支共用选定的项目文件。
            </FieldDescription>
          </Field>
          {opts.workspace && (
            <Field orientation="horizontal">
              <Checkbox
                id="pi-context"
                checked={!!opts.context}
                onCheckedChange={(v) => setOpts({ ...opts, context: v === true })}
              />
              <FieldLabel htmlFor="pi-context">信任此目录并读取其 AGENTS.md</FieldLabel>
            </Field>
          )}
          <Field>
            <FieldLabel htmlFor="pi-mode">系统提示词</FieldLabel>
            <Select
              value={opts.mode}
              onValueChange={(mode) => setOpts({ ...opts, mode: mode as PiChatOptions["mode"] })}
            >
              <SelectTrigger id="pi-mode" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {Object.entries(modes).map(([key, name]) => (
                    <SelectItem key={key} value={key}>
                      {name}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            {opts.mode !== "native" && (
              <Textarea
                aria-label="提示词内容"
                rows={5}
                maxLength={32000}
                placeholder={opts.mode === "append" ? "补充 PI 默认提示词" : "替换 PI 的默认提示词"}
                value={opts.prompt ?? ""}
                onChange={(e) => setOpts({ ...opts, prompt: e.target.value })}
              />
            )}
          </Field>
        </FieldGroup>
        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button disabled={busy || (opts.mode !== "native" && !opts.prompt?.trim())} onClick={create}>
            新建对话
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function branchTree(current: Conversation, rows: Conversation[]) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const children = new Map<number, Conversation[]>();
  for (const row of rows) {
    const id = row.parent_conversation_id;
    if (id) children.set(id, [...(children.get(id) ?? []), row]);
  }
  let root = current;
  const visited = new Set<number>();
  while (root.parent_conversation_id && byId.has(root.parent_conversation_id) && !visited.has(root.id)) {
    visited.add(root.id);
    root = byId.get(root.parent_conversation_id)!;
  }
  visited.clear();
  const tree: { row: Conversation; depth: number }[] = [];
  function visit(row: Conversation, depth: number) {
    if (visited.has(row.id)) return;
    visited.add(row.id);
    tree.push({ row, depth });
    for (const child of children.get(row.id) ?? []) visit(child, depth + 1);
  }
  visit(root, 0);
  return { tree, parent: root.parent_conversation_id };
}

export function PiBranches({
  current,
  rows,
  running,
  select,
  created,
}: {
  current: Conversation;
  rows: Conversation[];
  running: boolean;
  select: (id: number) => void;
  created: (row: Conversation, draft: string) => void;
}) {
  const [open, setOpen] = React.useState(false);
  const [points, setPoints] = React.useState<{ id: string; text: string }[]>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  React.useEffect(() => {
    if (!open || running) return;
    let live = true;
    setPoints(undefined);
    setError("");
    void api
      .piBranchPoints(current.id)
      .then((r) => {
        if (live) setPoints(r.points);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [open, current.id, running]);
  async function fork(entry: string) {
    setBusy(true);
    try {
      const result = await api.forkPi(current.id, entry);
      setOpen(false);
      created(result.conversation, result.draft);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const { tree, parent } = React.useMemo(() => branchTree(current, rows), [current, rows]);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="sm" title="对话分支" aria-label="对话分支">
          <GitBranch />
          分支
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>对话分支</DialogTitle>
          <DialogDescription>
            选择一条问题，从它之前的历史继续。原问题会放入草稿，附件需重新选择。分支不会回滚文件或已执行的操作。
          </DialogDescription>
        </DialogHeader>
        <div className="flex max-h-[55dvh] min-w-0 flex-col gap-1 overflow-auto">
          {parent && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setOpen(false);
                select(parent);
              }}
            >
              返回上级对话 #{parent}
            </Button>
          )}
          {tree.length > 1 &&
            tree.map(({ row, depth }) => (
              <Button
                variant={row.id === current.id ? "secondary" : "ghost"}
                aria-current={row.id === current.id ? "page" : undefined}
                style={{ paddingInlineStart: 12 + Math.min(depth, 7) * 14 }}
                key={row.id}
                className="justify-start"
                onClick={() => {
                  setOpen(false);
                  select(row.id);
                }}
              >
                <GitBranch />
                <span className="truncate">
                  {row.title} · #{row.id}
                  {row.id === current.id ? " · 当前" : ""}
                </span>
              </Button>
            ))}
          <p className="py-2 text-muted-foreground text-xs">从历史问题创建分支</p>
          {running ? (
            <p role="status">回复结束后可以创建分支</p>
          ) : (
            <>
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              {!error && !points && <p role="status">读取中…</p>}
              {points?.map((point, i) => (
                <Button
                  variant="ghost"
                  className="justify-start"
                  key={point.id}
                  disabled={busy}
                  onClick={() => void fork(point.id)}
                >
                  <span className="text-muted-foreground">{i + 1}</span>
                  <span className="truncate">{point.text || "附件消息"}</span>
                </Button>
              ))}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function PiQueue({ id, run }: { id: number; run: string }) {
  const [queue, setQueue] = React.useState<{ steering: string[]; followUp: string[] }>({ steering: [], followUp: [] });
  const load = React.useCallback(
    async (signal: AbortSignal) => {
      const result = await api.piQueue(id, run, signal);
      if (!signal.aborted) setQueue(result);
    },
    [id, run],
  );
  useVisiblePoll(load, 2500);
  const messages = [...queue.steering.map((t) => "纠偏 · " + t), ...queue.followUp.map((t) => "排队 · " + t)];
  if (!messages.length) return null;
  return (
    <div className="flex min-w-0 items-center gap-2" role="status">
      <div className="max-h-20 min-w-0 flex-1 overflow-auto">
        {messages.map((text, i) => (
          <p key={i} title={text} className="truncate text-xs">
            {text}
          </p>
        ))}
      </div>
      <Button
        variant="ghost"
        size="xs"
        onClick={() =>
          void api
            .clearPiQueue(id, run)
            .then(setQueue)
            .catch((e) => toast.error(e.message))
        }
      >
        清空待发
      </Button>
    </div>
  );
}
