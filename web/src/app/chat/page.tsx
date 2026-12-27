"use client";

import * as React from "react";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { toast } from "sonner";

import {
  ArrowLeft,
  Bot,
  Ellipsis,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Paperclip,
  Pencil,
  Search,
  Settings2,
  Square,
  SquarePen,
  X,
} from "lucide-react";

import { SessionLibrary, isPinned } from "./session-library";
import { PiSettings, PiBranches, PiQueue, PiSystemPrompt } from "./pi-controls";
import { FateMark } from "@/components/fate-brand";
import { ConversationPromptFollow } from "@/components/conversation-prompt-follow";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ComposerSendButton, ConversationComposer } from "@/components/conversation-composer";
import { ConversationToolCalls } from "@/components/conversation-tool-calls";
import { toolCallRevision } from "@/lib/tool-calls";
import { ModelPicker } from "@/components/model-picker";
import { SessionControls } from "@/components/session-controls";
import { MessageSearch } from "@/components/message-search";
import { messageSearchPosition } from "@/lib/message-search";
import { SourceTranscript } from "@/components/source-transcript";
import { Transcript } from "@/components/transcript";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroupButton, InputGroupTextarea } from "@/components/ui/input-group";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useConversationActivity } from "@/hooks/use-conversation-activity";
import { useIsMobile } from "@/hooks/use-mobile";
import { api } from "@/lib/api";
import type { Agent, ChatAttachment, Conversation, LLMProfile } from "@/lib/types";

type ChatAgent = Pick<Agent, "key" | "name" | "llm_profile_id">;
const emptyDraft: { text: string; attachments: ChatAttachment[] } = { text: "", attachments: [] };
export default function ChatPage() {
  return (
    <React.Suspense
      fallback={
        <p role="status" className="p-5 text-muted-foreground text-sm">
          正在加载会话…
        </p>
      }
    >
      <ChatWorkspace />
    </React.Suspense>
  );
}

function ChatWorkspace() {
  const searchParams = useSearchParams();
  const requested = searchParams.get("c");
  const searchAnchor = Number(searchParams.get("activity"));
  const searchingHistory = Number.isSafeInteger(searchAnchor) && searchAnchor > 0;
  const returnLatest = () => {
    const url = new URL(window.location.href);
    url.searchParams.delete("activity");
    url.searchParams.delete("message_query");
    url.searchParams.delete("message_field");
    url.searchParams.delete("message_offset");
    window.history.replaceState(null, "", url);
  };
  const [agents, setAgents] = React.useState<ChatAgent[]>([]);
  const [conversations, setConversations] = React.useState<Conversation[]>([]);
  const [listOpen, setListOpen] = React.useState(false);
  const [inspectorOpen, setInspectorOpen] = React.useState(false);
  const [linked, setLinked] = React.useState<Conversation>();
  const [sidebarHidden, setSidebarHidden] = React.useState(false);
  const [panel, setPanel] = React.useState<"outline" | "files">("outline");
  const [focusActivity, setFocusActivity] = React.useState<number>();
  const [profiles, setProfiles] = React.useState<LLMProfile[]>([]);
  const [profileError, setProfileError] = React.useState("");
  const [changingProfile, setChangingProfile] = React.useState(false);
  const [renameTarget, setRenameTarget] = React.useState<number | null>(null);
  const [titleDraft, setTitleDraft] = React.useState("");
  const [renameBusy, setRenameBusy] = React.useState(false);
  const [creating, setCreating] = React.useState(false);
  const [wide, setWide] = React.useState(false);
  const mobile = useIsMobile();
  React.useEffect(() => {
    const media = window.matchMedia("(min-width:1280px)");
    const update = () => setWide(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  React.useEffect(() => {
    let generation = 0;
    const load = async () => {
      const key = ++generation;
      try {
        const rows = await api.llmProfiles();
        if (generation !== key) return;
        setProfiles(rows);
        setProfileError("");
      } catch {
        if (generation === key) setProfileError("模型配置读取失败");
      }
    };
    void load();
    window.addEventListener("focus", load);
    return () => {
      generation++;
      window.removeEventListener("focus", load);
    };
  }, []);
  const [listLoading, setListLoading] = React.useState(true);
  const [listError, setListError] = React.useState("");
  const [deleteTarget, setDeleteTarget] = React.useState<Conversation | null>(null);
  const listRequest = React.useRef(0);
  // Preserve historical deep links without mixing task records into the library.
  const listed = requested === null ? conversations[0] : conversations.find((row) => String(row.id) === requested);
  const current = listed ?? (linked && String(linked.id) === requested ? linked : undefined);
  const selected = current?.id ?? null;
  const readOnly = Boolean(
    current && (current.read_only || current.independent === false || current.task_id != null || current.retired),
  );
  const selectedRef = React.useRef(selected);
  selectedRef.current = selected;
  const conversation = useConversationActivity(selected);
  const messages = conversation.items;
  const running = conversation.running;
  const interactiveRun = readOnly ? null : conversation.interactiveRun;
  const native = current?.agent_key === "pi" && current.task_id == null && !readOnly;
  const [queueRevision, setQueueRevision] = React.useState(0);
  const recent = [
    ...new Set(conversations.flatMap((row) => (row.pi_options?.workspace ? [row.pi_options.workspace] : []))),
  ].slice(0, 10);
  const [agentKey, setAgentKey] = React.useState("");
  const [drafts, setDrafts] = React.useState<Record<number, typeof emptyDraft>>({});
  const { text, attachments } = selected === null ? emptyDraft : (drafts[selected] ?? emptyDraft);
  const fileInput = React.useRef<HTMLInputElement>(null);
  const messageViewport = React.useRef<HTMLDivElement>(null);
  const [sending, setSending] = React.useState(false);
  const [error, setError] = React.useState("");
  const refreshConversations = React.useCallback(async () => {
    const request = ++listRequest.current;
    setListError("");
    try {
      const { conversations: rows, agents: choices } = await api.chatWorkspace();
      if (request !== listRequest.current) return;
      setConversations(rows);
      setAgents(choices);
      setAgentKey((old) =>
        choices.some((a) => a.key === old) ? old : (choices.find((a) => a.key === "pi")?.key ?? choices[0]?.key ?? ""),
      );
      if (requested && /^[1-9]\d*$/.test(requested) && !rows.some((row) => String(row.id) === requested)) {
        const row = await api.conversationInfo(requested);
        if (request === listRequest.current) setLinked(row);
      } else setLinked(undefined);
    } catch (err) {
      if (request === listRequest.current) {
        setLinked(undefined);
        setListError((err as Error).message);
      }
    } finally {
      if (request === listRequest.current) setListLoading(false);
    }
  }, [requested]);

  React.useEffect(() => {
    void refreshConversations();
    return () => {
      listRequest.current++;
    };
  }, [refreshConversations]);

  React.useEffect(() => {
    if (requested !== null || selected === null) return;
    const url = new URL(window.location.href);
    if (url.searchParams.has("c")) return;
    url.searchParams.set("c", String(selected));
    window.history.replaceState(null, "", url);
  }, [requested, selected]);

  function selectConversation(id: number | null, replace = false) {
    const url = new URL(window.location.href);
    url.searchParams.delete("activity");
    url.searchParams.delete("message_query");
    url.searchParams.delete("message_field");
    url.searchParams.delete("message_offset");
    if (id === null) url.searchParams.delete("c");
    else url.searchParams.set("c", String(id));
    if (replace) window.history.replaceState(null, "", url);
    else if (url.href !== window.location.href) window.history.pushState(null, "", url);
    setError("");
    setListOpen(false);
  }

  function updateDraft(id: number, update: (draft: typeof emptyDraft) => typeof emptyDraft) {
    setDrafts((current) => ({ ...current, [id]: update(current[id] ?? emptyDraft) }));
  }

  function created(row: Conversation, draft?: string) {
    setConversations((current) => [row, ...current.filter((item) => item.id !== row.id)]);
    if (draft) updateDraft(row.id, () => ({ text: draft, attachments: [] }));
    selectConversation(row.id);
  }

  async function createConversation() {
    if (!agentKey || creating) return;
    setCreating(true);
    setError("");
    try {
      const row = await api.createConversation(agentKey, "新对话");
      created(row);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  }

  async function pickFiles(files: FileList | null) {
    if (readOnly || !selected || !files?.length) return;
    setError("");
    setSending(true);
    const uploadConversation = selected;
    try {
      const result = await api.chatUpload("session", String(uploadConversation), Array.from(files));
      updateDraft(uploadConversation, (current) => ({
        ...current,
        attachments: [...current.attachments, ...result.attachments],
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  const canQueue = !!interactiveRun && !sending && !!text.trim() && !attachments.length;
  async function enqueue(mode: "steer" | "followUp") {
    if (!canQueue || !selected || !interactiveRun) return;
    setSending(true);
    setError("");
    try {
      const { status } = await api.queuePiMessage(selected, interactiveRun, mode, text);
      updateDraft(selected, (draft) => (draft.text === text ? { ...draft, text: "" } : draft));
      if (selectedRef.current === selected) {
        setQueueRevision((n) => n + 1);
        const pending = mode === "steer" ? "已提交纠偏" : "已排队";
        toast.success(status === "handled" ? "PI 已处理消息" : pending);
      }
    } catch (err) {
      if (selectedRef.current === selected) setError((err as Error).message);
    } finally {
      setSending(false);
    }
  }

  async function send() {
    if (readOnly || !selected || (!text.trim() && !attachments.length) || sending || running) return;
    setSending(true);
    setError("");
    const sentText = text,
      sentAttachments = attachments,
      requestID = crypto.randomUUID(),
      conversationID = selected;
    setFocusActivity(undefined);
    conversation.add({
      seq: -Date.now(),
      worker: "user",
      kind: "user",
      summary: sentText,
      detail: sentText,
      ts: new Date().toISOString(),
      turn_id: requestID,
      metadata: { turn_id: requestID, attachments: sentAttachments },
    });
    updateDraft(conversationID, () => emptyDraft);
    conversation.setStatus("queued");
    try {
      await api.sendConversationMessage(conversationID, sentText, sentAttachments, requestID);
      await refreshConversations();
    } catch (err) {
      try {
        const history = await api.conversationHistory(conversationID);
        conversation.reconcile(history.items);
        if (!history.items.some((a) => (a.turn_id ?? a.metadata?.turn_id) === requestID)) {
          conversation.removePending(requestID);
          conversation.setStatus("idle");
          updateDraft(conversationID, () => ({ text: sentText, attachments: sentAttachments }));
          if (selectedRef.current === conversationID) setError((err as Error).message);
        }
      } catch {
        if (selectedRef.current === conversationID) setError("发送状态待确认，恢复连接后核对记录，请勿重复发送");
      }
    } finally {
      setSending(false);
    }
  }

  async function stop() {
    if (!selected || readOnly) return;
    conversation.setStatus("stopping");
    try {
      const result = await api.stopConversation(selected);
      conversation.setStatus(result.status);
      await refreshConversations();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function togglePin(row: Conversation) {
    try {
      await api.pinConversation(row.id, !isPinned(row));
      await refreshConversations();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function remove(row: Conversation) {
    try {
      const result = await api.deleteConversation(row.id);
      if (result.deleted) {
        setConversations((rows) => rows.filter((item) => item.id !== row.id));
        if (selectedRef.current === row.id) {
          selectConversation(conversations.find((item) => item.id !== row.id)?.id ?? null, true);
          return;
        }
      }
      await refreshConversations();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const currentAgent = agents.find((agent) => agent.key === (current?.agent_key ?? agentKey));
  const configuredProfile = current?.llm_profile_id ?? currentAgent?.llm_profile_id;
  const profile = configuredProfile
    ? profiles.find((p) => String(p.id) === String(configuredProfile))
    : profiles.find((p) => p.is_default);
  const fileRows = [
    ...new Map(messages.flatMap((m) => m.metadata?.attachments ?? []).map((file) => [file.path, file])).values(),
  ];
  const userMessages = messages.filter((m) => m.kind === "user");
  React.useEffect(() => {
    setFocusActivity(undefined);
    setRenameTarget(null);
    void selected;
  }, [selected]);
  async function changeProfile(value: string) {
    if (!selected || readOnly || running || changingProfile) return;
    setChangingProfile(true);
    setError("");
    try {
      await api.updateConversationProfile(selected, value === "default" ? null : Number(value));
      await refreshConversations();
    } catch (e) {
      setError(e instanceof Error ? e.message : "切换失败");
    } finally {
      setChangingProfile(false);
    }
  }
  async function rename() {
    if (!renameTarget || !titleDraft.trim() || renameBusy) return;
    setRenameBusy(true);
    try {
      await api.renameConversation(renameTarget, titleDraft.trim());
      await refreshConversations();
      setRenameTarget(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "重命名失败");
    } finally {
      setRenameBusy(false);
    }
  }
  function locate(seq: number) {
    setFocusActivity(seq);
    if (!wide) setInspectorOpen(false);
  }
  const loading = listLoading || conversation.loading;
  const welcome = current ? "今天想聊点什么？" : "开始一段新对话";
  const steeringHint = mobile ? "输入纠偏消息…" : "Enter 纠偏，⌘/Ctrl + Enter 排队";
  const messageHint = running ? "可先编辑，等待回复状态更新…" : "输入消息，Shift+Enter 换行…";
  let emptyMessage = agents.length ? "直接开始，或为项目选择工作目录。" : "暂无已启用的对话 Agent。";
  if (listLoading || conversation.loading) emptyMessage = "正在加载对话…";
  else if (requested) emptyMessage = "找不到链接指向的会话，请从列表选择。";

  function beginRename(row: Conversation) {
    setTitleDraft(row.title || "");
    setRenameTarget(row.id);
  }
  const sidebar = (
    <>
      <div className="pi-brand">
        <FateMark />
        <span className="flex-1">Fate Chat</span>
        <Button
          variant="ghost"
          size="icon-sm"
          title="收起会话列表"
          aria-label="收起会话列表"
          onClick={() => (mobile ? setListOpen(false) : setSidebarHidden(true))}
        >
          {mobile ? <X /> : <PanelLeftClose />}
        </Button>
      </div>
      <div className="flex gap-2">
        <Button className="min-w-0 flex-1" disabled={!agentKey || creating} onClick={() => void createConversation()}>
          {creating ? <Loader2 className="animate-spin" /> : <SquarePen />}新对话
        </Button>
        {agentKey === "pi" && <PiSettings recent={recent} created={created} />}
      </div>
      <SessionLibrary
        rows={conversations}
        loading={listLoading}
        error={listError}
        running={running}
        selected={selected}
        retry={refreshConversations}
        select={selectConversation}
        rename={beginRename}
        pin={togglePin}
        remove={setDeleteTarget}
      />
      <div className="pi-library-footer">
        <Select value={agentKey} onValueChange={setAgentKey} disabled={!agents.length}>
          <SelectTrigger aria-label="新对话 Agent" title="新对话使用的 Agent" className="w-full">
            <Bot />
            <span className="text-muted-foreground text-xs">新对话使用</span>
            <SelectValue placeholder="暂无可用 Agent" />
          </SelectTrigger>
          <SelectContent position="popper" side="top" align="start">
            <SelectGroup>
              {agents.map((a) => (
                <SelectItem key={a.key} value={a.key}>
                  {a.name}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <div className="flex items-center justify-between gap-1">
          <Button asChild variant="ghost" size="sm">
            <Link href="/dashboard" prefetch={false}>
              <ArrowLeft />
              返回 Fate
            </Link>
          </Button>
          <Button asChild variant="ghost" size="sm">
            <a href="/dashboard/?settings=true&settingsTab=llm" target="_blank" rel="noopener noreferrer">
              <Settings2 />
              模型配置
            </a>
          </Button>
        </div>
      </div>
    </>
  );

  const sessionActions = (
    <>
      <ConversationToolCalls conversationId={selected} revision={toolCallRevision(conversation.records, running)} />
      {native && current && (
        <>
          <PiBranches
            key={current.id}
            current={current}
            rows={conversations}
            running={running}
            select={selectConversation}
            created={created}
          />
          <PiSystemPrompt key={`prompt-${current.id}`} id={current.id} />
          <PiSettings key={`settings-${current.id}`} current={current} recent={recent} created={created} />
        </>
      )}
      {current && !native && !readOnly && (
        <Button variant="ghost" size="sm" asChild>
          <a
            href={`/dashboard/?settings=true&settingsTab=agents&settingsAgent=${encodeURIComponent(current.agent_key)}`}
            target="_blank"
            rel="noopener noreferrer"
            title="Agent 配置"
          >
            <Bot />
            Agent 配置
          </a>
        </Button>
      )}
    </>
  );
  const inspector = (
    <>
      <header className="pi-inspector-head">
        <Tabs value={panel} onValueChange={(v) => setPanel(v as typeof panel)} className="min-w-0 flex-1">
          <TabsList className="w-full">
            <TabsTrigger value="outline">对话目录</TabsTrigger>
            <TabsTrigger value="files">附件 {fileRows.length || ""}</TabsTrigger>
          </TabsList>
        </Tabs>

        <Button variant="ghost" size="icon-sm" aria-label="关闭侧栏" onClick={() => setInspectorOpen(false)}>
          <X />
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {conversation.hasMore && (
          <Button
            variant="ghost"
            size="sm"
            disabled={conversation.loading}
            onClick={() => void conversation.loadEarlier()}
          >
            加载更早记录
          </Button>
        )}
        {panel === "outline" &&
          userMessages.map((m, i) => {
            const index = messages.indexOf(m),
              end = messages.findIndex((v, j) => j > index && v.kind === "user");
            const answer = messages
              .slice(index + 1, end < 0 ? undefined : end)
              .filter((v) => v.kind === "assistant" || v.kind === "text")
              .at(-1);
            return (
              <Button
                variant="ghost"
                type="button"
                className="pi-outline-row h-auto whitespace-normal"
                key={m.seq}
                onClick={() => locate(m.seq)}
              >
                <span className="font-mono text-muted-foreground text-xs">{String(i + 1).padStart(2, "0")}</span>
                <span className="min-w-0">
                  <strong className="line-clamp-2 font-medium">{m.detail || m.summary || "附件消息"}</strong>
                  {answer && (
                    <span className="mt-2 block truncate text-muted-foreground">
                      A · {answer.summary || answer.detail}
                    </span>
                  )}
                </span>
              </Button>
            );
          })}
        {panel === "files" &&
          fileRows.map((f) => (
            <div key={f.path} className="flex flex-col gap-2 border-b p-4">
              <strong className="break-all text-sm">{f.name}</strong>
              <code className="break-all text-muted-foreground text-xs">{f.path}</code>
              <span className="text-muted-foreground text-xs">{Math.ceil(f.size / 1024)} KB</span>
            </div>
          ))}
        {((panel === "outline" && !userMessages.length) || (panel === "files" && !fileRows.length)) && (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>暂无{panel === "outline" ? "对话" : "附件"}</EmptyTitle>
              <EmptyDescription>发送消息后会显示记录。</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </div>
    </>
  );
  return (
    <main className="pi-shell" aria-label="Fate Chat 独立对话">
      {!mobile && !sidebarHidden && (
        <aside aria-label="会话列表" className="pi-sessions">
          {sidebar}
        </aside>
      )}
      <Sheet open={mobile && listOpen} onOpenChange={setListOpen}>
        <SheetContent side="left" showCloseButton={false} className="p-0">
          <SheetHeader className="sr-only">
            <SheetTitle>会话列表</SheetTitle>
            <SheetDescription>选择会话或工作区</SheetDescription>
          </SheetHeader>
          <aside className="pi-sessions h-full">{sidebar}</aside>
        </SheetContent>
      </Sheet>
      <section className="pi-dialogue" aria-label="聊天内容">
        <header className="pi-topbar">
          {(mobile || sidebarHidden) && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="打开会话列表"
              title="打开会话列表"
              onClick={() => (mobile ? setListOpen(true) : setSidebarHidden(false))}
            >
              <PanelLeftOpen />
            </Button>
          )}
          <div className="pi-heading">
            <h1 className="truncate" title={current?.title}>
              {current?.title || "Fate Chat"}
            </h1>
            {current && !readOnly && (
              <Button
                variant="ghost"
                size="icon-sm"
                title="重命名对话"
                aria-label="重命名对话"
                onClick={() => beginRename(current)}
              >
                <Pencil />
              </Button>
            )}
          </div>
          {!mobile && selected && (
            <nav className="pi-actions" aria-label="会话工具">
              {sessionActions}
            </nav>
          )}
          <MessageSearch
            independent
            current={selected ? { conversation: String(selected) } : undefined}
            trigger={
              <Button variant="ghost" size="icon-sm" aria-label="搜索对话消息" title="搜索对话消息">
                <Search />
              </Button>
            }
          />
          <Button
            variant="ghost"
            size="icon-sm"
            title="对话目录和附件"
            aria-label="对话目录和附件"
            aria-expanded={inspectorOpen}
            disabled={!selected}
            onClick={() => setInspectorOpen((v) => !v)}
          >
            <PanelRight />
          </Button>
          {mobile && selected && (
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label="会话工具">
                  <Ellipsis />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="flex w-48 flex-col p-1 [&>button]:justify-start">
                {sessionActions}
              </PopoverContent>
            </Popover>
          )}
        </header>
        {searchingHistory && selected ? (
          <SourceTranscript
            key={`${selected}:${searchAnchor}`}
            conversationId={selected}
            session="conversation"
            anchor={searchAnchor}
            searchQuery={searchParams.get("message_query") || ""}
            searchMode
            searchPosition={messageSearchPosition(searchParams, searchAnchor)}
            onLatest={returnLatest}
          />
        ) : (
          <MessageScrollerProvider
            key={selected}
            autoScroll
            scrollMargin={0}
            scrollPreviousItemPeek={0}
            scrollEdgeThreshold={60}
          >
            <MessageScroller>
              <MessageScrollerViewport ref={messageViewport} preserveScrollOnPrepend aria-label="对话消息">
                <MessageScrollerContent className="pi-message-content">
                  {conversation.hasMore && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={conversation.loading}
                      onClick={(e) =>
                        void conversation.loadEarlier(
                          e.currentTarget.closest<HTMLElement>('[data-slot="message-scroller-viewport"]'),
                        )
                      }
                    >
                      {conversation.loading ? "加载中…" : "加载更早消息"}
                    </Button>
                  )}
                  <Transcript
                    conversationId={selected ?? undefined}
                    activity={messages}
                    live={running}
                    pendingStatus={conversation.status === "stopping" ? "stopping" : undefined}
                    chat
                    model={profile?.model}
                    scrollItems
                    focusActivity={focusActivity}
                    fetchDetail={(seq) =>
                      selected === null ? Promise.resolve("") : api.conversationMsgDetail(selected, seq)
                    }
                  />
                  {!messages.length && !conversation.error && !listError && (
                    <div className="pi-welcome">
                      <FateMark size={54} />
                      <h2>{loading ? "正在加载…" : welcome}</h2>
                      {current && !conversation.loading ? (
                        <p>
                          {current.agent_name || currentAgent?.name || current.agent_key}
                          {current.pi_options?.workspace && <span> · {current.pi_options.workspace}</span>}
                        </p>
                      ) : (
                        <p>{emptyMessage}</p>
                      )}
                      {!current && !listLoading && (
                        <div className="flex flex-wrap justify-center gap-2">
                          <Button disabled={!agentKey || creating} onClick={() => void createConversation()}>
                            <SquarePen />
                            新对话
                          </Button>
                          {agentKey === "pi" && <PiSettings recent={recent} created={created} expanded />}
                        </div>
                      )}
                    </div>
                  )}
                </MessageScrollerContent>
              </MessageScrollerViewport>
              <ConversationPromptFollow
                viewport={messageViewport}
                running={running}
                messages={messages}
                locating={focusActivity != null}
              />
              <MessageScrollerButton className="conversation-jump" aria-label="滚动到最新消息" title="滚动到最新消息" />
            </MessageScroller>
          </MessageScrollerProvider>
        )}
        {selected && !conversation.connected && !conversation.loading && !conversation.error && (
          <p role="status" className="px-4 text-muted-foreground text-xs">
            实时连接恢复中，已有内容已保留
          </p>
        )}
        {(error || conversation.error || profileError || (listError && (mobile || sidebarHidden))) && (
          <div role="alert" className="border-t p-3 text-destructive text-sm">
            {error || conversation.error || profileError || listError}
            {listError && (
              <Button variant="link" size="sm" onClick={() => void refreshConversations()}>
                重试
              </Button>
            )}
            {conversation.historyFailed && (
              <Button
                variant="link"
                onClick={() => {
                  setError("");
                  conversation.retryHistory();
                }}
              >
                重试
              </Button>
            )}
          </div>
        )}
        {readOnly ? (
          <p role="status" className="border-t p-4 text-muted-foreground text-sm">
            此为只读会话。
            {current?.task_id && (
              <Link className="ml-2 underline" href={`/function/tasks/detail?id=${current.task_id}&tab=sessions`}>
                前往任务 #{current.task_id}
              </Link>
            )}
          </p>
        ) : (
          selected !== null && (
            <ConversationComposer
              notice={
                interactiveRun && (
                  <PiQueue key={`${selected}-${interactiveRun}-${queueRevision}`} id={selected} run={interactiveRun} />
                )
              }
              attachments={
                !!attachments.length && (
                  <div className="pi-composer-attachments">
                    <ul className="flex flex-wrap gap-2" aria-label="待发送附件">
                      {attachments.map((f) => (
                        <li
                          key={f.path}
                          className="flex min-w-0 max-w-full items-center gap-2 rounded border p-1 text-xs"
                        >
                          <span className="truncate">{f.name}</span>
                          <InputGroupButton
                            size="icon-xs"
                            aria-label={`移除 ${f.name}`}
                            onClick={() =>
                              updateDraft(selected, (d) => ({
                                ...d,
                                attachments: d.attachments.filter((a) => a.path !== f.path),
                              }))
                            }
                          >
                            <X />
                          </InputGroupButton>
                        </li>
                      ))}
                    </ul>
                  </div>
                )
              }
              editor={
                <InputGroupTextarea
                  aria-label="会话消息"
                  placeholder={interactiveRun ? steeringHint : messageHint}
                  value={text}
                  disabled={sending}
                  rows={1}
                  onChange={(e) => {
                    const value = e.currentTarget.value;
                    updateDraft(selected, (d) => ({ ...d, text: value }));
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      if (interactiveRun) void enqueue(e.ctrlKey || e.metaKey ? "followUp" : "steer");
                      else if (!running) void send();
                    }
                  }}
                />
              }
              actions={
                running ? (
                  <>
                    {interactiveRun && (
                      <>
                        <InputGroupButton
                          size="sm"
                          title="本轮工具执行完后，优先处理这条消息"
                          disabled={!canQueue}
                          onClick={() => void enqueue("steer")}
                        >
                          纠偏
                        </InputGroupButton>
                        <InputGroupButton
                          size="sm"
                          title="当前工作完成后再处理"
                          disabled={!canQueue}
                          onClick={() => void enqueue("followUp")}
                        >
                          排队
                        </InputGroupButton>
                      </>
                    )}
                    <InputGroupButton variant="destructive" size="sm" aria-label="停止生成" onClick={() => void stop()}>
                      <Square />
                      停止
                    </InputGroupButton>
                  </>
                ) : (
                  <ComposerSendButton
                    label="发送"
                    sending={sending}
                    disabled={sending || (!text.trim() && !attachments.length)}
                    onClick={() => void send()}
                  />
                )
              }
              footer={
                <>
                  <div className="flex min-w-0 items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="pi-composer-control"
                      aria-label="上传附件"
                      title="上传附件"
                      disabled={sending || !!interactiveRun}
                      onClick={() => fileInput.current?.click()}
                    >
                      <Paperclip />
                    </Button>
                    <input
                      ref={fileInput}
                      type="file"
                      hidden
                      multiple
                      onChange={(e) => {
                        void pickFiles(e.currentTarget.files);
                        e.currentTarget.value = "";
                      }}
                    />
                    <ModelPicker
                      profiles={profiles}
                      value={String(current?.llm_profile_id ?? "default")}
                      resolved={profile}
                      showProfileName
                      disabled={running || changingProfile || readOnly}
                      onChange={(value) => void changeProfile(value)}
                    />
                  </div>
                  <SessionControls
                    key={selected}
                    target={{ conversationId: selected }}
                    running={running}
                    disabled={readOnly}
                  />
                </>
              }
            />
          )
        )}
      </section>
      {inspectorOpen && wide && (
        <aside aria-label="会话详情侧栏" className="pi-inspector">
          {inspector}
        </aside>
      )}
      <Sheet open={inspectorOpen && !wide} onOpenChange={setInspectorOpen}>
        <SheetContent showCloseButton={false} className="gap-0 p-0">
          <SheetHeader className="sr-only">
            <SheetTitle>会话详情</SheetTitle>
            <SheetDescription>对话目录和附件</SheetDescription>
          </SheetHeader>
          {inspector}
        </SheetContent>
      </Sheet>
      <Dialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>重命名会话</DialogTitle>
            <DialogDescription>为这段对话设置便于查找的名称。</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void rename();
            }}
            className="flex flex-col gap-4"
          >
            <Field>
              <FieldLabel htmlFor="session-title">标题</FieldLabel>
              <Input
                id="session-title"
                value={titleDraft}
                maxLength={120}
                onChange={(e) => setTitleDraft(e.target.value)}
              />
            </Field>
            <DialogFooter>
              <Button type="submit" disabled={renameBusy || !titleDraft.trim()}>
                {renameBusy ? "保存中…" : "保存"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(v) => {
          if (!v) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除对话？</AlertDialogTitle>
            <AlertDialogDescription>
              「{deleteTarget?.title ?? "新对话"}」的消息和执行记录将一并删除。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <Button
              variant="destructive"
              onClick={() => {
                if (deleteTarget) void remove(deleteTarget);
                setDeleteTarget(null);
              }}
            >
              删除对话
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
