export type MessageSearchScope = { task: string; session: string } | { conversation: string } | { scope: "independent" } | Record<string, never>;
export interface MessageSearchHit {
  key: string;
  source: "task" | "conversation";
  id: number;
  task_id: number | null;
  conversation_id: number | null;
  title: string;
  session: string | null;
  kind: string;
  worker: string;
  created_at: string;
  snippet: string;
  field: "summary" | "detail";
  match_offset: number;
}
export interface MessageSearchPage {
  items: MessageSearchHit[];
  next_cursor: string;
}
export function messageSearchURL(hit: MessageSearchHit, query: string) {
  const params = new URLSearchParams({
    activity: String(hit.id),
    message_query: query,
    message_field: hit.field,
    message_offset: String(hit.match_offset),
  });
  if (hit.source === "conversation") {
    params.set("c", String(hit.conversation_id));
    return `/chat?${params}`;
  }
  params.set("id", String(hit.task_id));
  params.set("tab", "sessions");
  params.set("section", "chat");
  params.set("session", hit.session ?? "main:0");
  return `/function/tasks/detail?${params}`;
}

export function messageSearchPosition(params: { get: (key: string) => string | null }, seq: number) {
  const offset = Number(params.get("message_offset"));
  return {
    seq,
    field: params.get("message_field") === "summary" ? ("summary" as const) : ("detail" as const),
    offset: Number.isSafeInteger(offset) && offset >= 0 && offset <= 2147483646 ? offset : 0,
  };
}
