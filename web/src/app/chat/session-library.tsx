"use client";

import * as React from "react";
import {
  ChevronDown,
  Ellipsis,
  FolderClosed,
  GitBranch,
  Loader2,
  MessagesSquare,
  Pencil,
  Pin,
  PinOff,
  Search,
  Trash2,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import type { Conversation } from "@/lib/types";

export const isPinned = (row: Conversation) => row.pinned ?? Boolean(row.pinned_at);
const toTime = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const toDate = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" });

function sessionGroups(rows: Conversation[], query: string) {
  const groups = new Map<string, { label: string; path?: string; rows: Conversation[] }>();
  for (const row of rows) {
    const path = row.pi_options?.workspace;
    if (query && ![row.title, row.agent_name, row.agent_key, path].some((v) => v?.toLowerCase().includes(query)))
      continue;
    const pinned = isPinned(row);
    const source = path ? `project:${path}` : `agent:${row.agent_key}`;
    const key = pinned ? "pinned" : source;
    const group = groups.get(key);
    if (group) {
      group.rows.push(row);
      continue;
    }
    const agent = row.agent_key === "pi" ? "普通对话" : (row.agent_name ?? row.agent_key);
    const label = pinned ? "已置顶" : (path?.replaceAll("\\", "/").split("/").filter(Boolean).at(-1) ?? agent);
    groups.set(key, { label, path: pinned ? undefined : path, rows: [row] });
  }
  return groups;
}

type LibraryProps = {
  rows: Conversation[];
  selected: number | null;
  running: boolean;
  loading: boolean;
  error: string;
  retry: () => void;
  select: (id: number) => void;
  rename: (row: Conversation) => void;
  pin: (row: Conversation) => void;
  remove: (row: Conversation) => void;
};

export function SessionLibrary({
  rows,
  selected,
  running,
  loading,
  error,
  retry,
  select,
  rename,
  pin,
  remove,
}: LibraryProps) {
  const [filter, setFilter] = React.useState("");
  const needle = filter.trim().toLowerCase();
  const groups = React.useMemo(() => sessionGroups(rows, needle), [rows, needle]);
  const today = new Date().toDateString();
  return (
    <>
      <InputGroup className="h-9 bg-background shadow-none">
        <InputGroupInput
          type="search"
          aria-label="筛选对话"
          placeholder="搜索对话或项目"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && filter) {
              event.preventDefault();
              setFilter("");
            }
          }}
        />
        <InputGroupAddon>
          <Search />
        </InputGroupAddon>
      </InputGroup>
      <nav className="pi-history" aria-label="历史对话">
        {loading && <p role="status">正在加载对话…</p>}
        {error && (
          <p role="alert">
            {error}
            <Button variant="link" size="sm" onClick={retry}>
              重试
            </Button>
          </p>
        )}
        {!loading && !error && !groups.size && <p>{needle ? "没有匹配的对话" : "暂无历史对话"}</p>}
        {[...groups].map(([key, group]) => {
          const sourceIcon = group.path ? FolderClosed : MessagesSquare;
          const Icon = key === "pinned" ? Pin : sourceIcon;
          return (
            <Collapsible key={needle ? `filter:${key}` : key} defaultOpen>
              <CollapsibleTrigger asChild>
                <Button variant="ghost" size="sm" className="pi-group" title={group.path ?? group.label}>
                  <ChevronDown className="pi-disclosure" />
                  <Icon />
                  <span className="min-w-0 flex-1 truncate text-left">{group.label}</span>
                  <span className="font-normal text-xs tabular-nums">{group.rows.length}</span>
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <ul>
                  {group.rows.map((row) => {
                    const active = selected === row.id;
                    const title = row.title || "新对话";
                    const date = new Date(row.updated_at || row.created_at);
                    return (
                      <li key={row.id} className="pi-session" data-current={active || undefined}>
                        <Button
                          variant="ghost"
                          aria-current={active ? "page" : undefined}
                          title={title}
                          className="min-w-0 flex-1 justify-start gap-2 px-1.5"
                          onClick={() => select(row.id)}
                        >
                          {row.parent_conversation_id && <GitBranch aria-label="分支" />}
                          <span className="flex-1 truncate text-left">{title}</span>
                          {(active ? running : row.running) ? (
                            <Loader2 className="animate-spin" aria-label="运行中" />
                          ) : (
                            Number.isFinite(date.valueOf()) && (
                              <time title={date.toLocaleString()} dateTime={date.toISOString()}>
                                {(date.toDateString() === today ? toTime : toDate).format(date)}
                              </time>
                            )
                          )}
                        </Button>
                        {!row.read_only && (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="icon-sm" aria-label={`${title}的更多操作`}>
                                <Ellipsis />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuGroup>
                                <DropdownMenuItem onSelect={() => rename(row)}>
                                  <Pencil />
                                  重命名
                                </DropdownMenuItem>
                                <DropdownMenuItem onSelect={() => pin(row)}>
                                  {isPinned(row) ? <PinOff /> : <Pin />}
                                  {isPinned(row) ? "取消置顶" : "置顶"}
                                </DropdownMenuItem>
                                <DropdownMenuItem variant="destructive" onSelect={() => remove(row)}>
                                  <Trash2 />
                                  删除对话
                                </DropdownMenuItem>
                              </DropdownMenuGroup>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </CollapsibleContent>
            </Collapsible>
          );
        })}
      </nav>
    </>
  );
}
