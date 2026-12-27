"use client";

import * as React from "react";

import { CheckCircle2, CircleAlert, Info, LockKeyhole } from "lucide-react";

import { ComposerSendButton, ConversationComposer } from "@/components/conversation-composer";
import { InputGroupTextarea } from "@/components/ui/input-group";
import { useWorkspaceState } from "@/hooks/use-workspace-state";
import { api } from "@/lib/api";
import { shouldSubmitOnKey, useChatSendMode } from "@/lib/chat-send-mode";

export function WorkerComposer({
  taskId,
  intentId,
  disabledReason,
  onSent,
  footer,
}: {
  taskId: string;
  intentId: string;
  disabledReason?: string;
  onSent: () => void;
  footer?: (draft: string) => React.ReactNode;
}) {
  const [text, setText] = useWorkspaceState(`task:${taskId}`, `worker-draft:${intentId}`, "");
  const [sending, setSending] = React.useState(false);
  const pending = React.useRef(false);
  const [error, setError] = React.useState("");
  const [receipt, setReceipt] = React.useState("");
  const sendMode = useChatSendMode(),
    id = React.useId();
  const tooLong = Array.from(text).length > 4000;
  const compact = Boolean(disabledReason && !text);
  const warning = tooLong ? "消息最多 4000 字符。" : error;
  const message = disabledReason ?? (warning || receipt || "发送后将中断当前调用，待停止后按新消息继续。");
  const feedback = (warning && CircleAlert) || (receipt && CheckCircle2) || Info;
  const StatusIcon = disabledReason ? LockKeyhole : feedback;

  async function send() {
    if (disabledReason || pending.current || !text.trim() || tooLong) return;
    pending.current = true;
    setSending(true);
    setError("");
    setReceipt("");
    try {
      const result = await api.steerWorker(taskId, intentId, text);
      setText("");
      setReceipt(
        result.status === "handled" ? "消息已由 PI 扩展处理。" : "已请求立即纠偏，当前调用停止后应用消息并继续。",
      );
      onSent();
    } catch (e) {
      setError(e instanceof Error ? e.message : "发送失败，请重试");
    } finally {
      pending.current = false;
      setSending(false);
    }
  }
  return (
    <form
      className="worker-composer min-w-0 shrink-0"
      data-compact={compact || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      aria-label={`直接对话 Worker #${intentId}`}
    >
      <ConversationComposer
        editor={
          !compact && (
            <InputGroupTextarea
              id={id}
              value={text}
              rows={1}
              disabled={!!disabledReason || sending}
              aria-label={`对话 Worker #${intentId}`}
              aria-describedby={`${id}-help`}
              aria-invalid={!!error || tooLong}
              placeholder="补充信息或调整当前意图的执行方式…"
              onChange={(e) => {
                setText(e.target.value);
                setError("");
                setReceipt("");
              }}
              onKeyDown={(e) => {
                if (shouldSubmitOnKey(e, sendMode)) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
          )
        }
        actions={
          <ComposerSendButton
            type="submit"
            label="发送给 Worker"
            sending={sending}
            disabled={!!disabledReason || sending || !text.trim() || tooLong}
          />
        }
        leading={
          <p
            id={`${id}-help`}
            className="worker-composer-status"
            data-error={(!disabledReason && !!warning) || undefined}
            role={!disabledReason && warning ? "alert" : "status"}
          >
            <StatusIcon aria-hidden="true" />
            <span>{message}</span>
          </p>
        }
        footer={footer?.(text)}
      />
    </form>
  );
}
