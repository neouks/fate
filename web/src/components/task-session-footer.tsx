"use client";
import * as React from "react";

import { ModelPicker } from "@/components/model-picker";
import { SessionControls } from "@/components/session-controls";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useVisiblePoll } from "@/hooks/use-visible-poll";
import { api } from "@/lib/api";
import { sessionRequestError } from "@/lib/session-usage";
import type { LLMProfile } from "@/lib/types";

type TaskSessionFooterProps = {
  taskId: string;
  session: string;
  running: boolean;
  readOnly?: boolean;
  showModelPicker?: boolean;
};

export function TaskSessionFooter({ showModelPicker = true, readOnly = false, ...props }: TaskSessionFooterProps) {
  return (
    <>
      {showModelPicker && <TaskSessionModel {...props} readOnly={readOnly} />}
      <SessionControls
        target={{ taskId: props.taskId, session: props.session }}
        running={props.running}
        disabled={readOnly}
      />
    </>
  );
}

function TaskSessionModel({ taskId, session, running, readOnly }: TaskSessionFooterProps) {
  const [profiles, setProfiles] = React.useState<LLMProfile[]>([]);
  const [selection, setSelection] = React.useState<{
    key: string;
    profileId: number | null;
    resolvedId?: number;
  } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [loading, setLoading] = React.useState(true);
  const [revision, retry] = React.useReducer((n) => n + 1, 0);
  const key = `${taskId}:${session}`;
  const load = React.useCallback(
    async (signal: AbortSignal) => {
      void revision;
      setLoading(true);
      const [rows, model] = await Promise.allSettled([
        api.llmProfiles(),
        api.taskSessionModel(taskId, session, signal),
      ]);
      if (signal.aborted) return false;
      setLoading(false);
      if (rows.status === "fulfilled") setProfiles(rows.value);
      if (model.status === "fulfilled") {
        setSelection({ key, profileId: model.value.profile_id, resolvedId: model.value.resolution.profile_id });
      }
      const modelFailure = model.status === "rejected" ? model.reason : null;
      const failure = rows.status === "rejected" ? rows.reason : modelFailure;
      setError(failure ? sessionRequestError(failure, "会话模型") : "");
      return !failure;
    },
    [taskId, session, key, revision],
  );
  useVisiblePoll(load, running ? 5000 : 30000);
  const current = selection?.key === key ? selection : null;
  const pendingLabel = loading ? "读取模型…" : undefined;
  const profile = profiles.find((p) => String(p.id) === String(current?.resolvedId));
  async function change(value: string) {
    if (busy || readOnly) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api.setTaskSessionModel(taskId, session, value === "default" ? null : Number(value));
      const refreshed = await load(new AbortController().signal);
      if (refreshed) setNotice("已保存，仅此会话的下次执行使用新模型。");
    } catch (e) {
      setError(sessionRequestError(e, "会话模型"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <ModelPicker
        profiles={profiles}
        value={String(current?.profileId ?? "default")}
        resolved={profile}
        placeholder={error ? "模型暂不可用" : pendingLabel}
        disabled={busy || readOnly || !current || Boolean(error)}
        onChange={(v) => void change(v)}
      />
      {error && (
        <Alert variant="destructive" className="basis-full">
          <AlertTitle>会话模型暂不可用</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={[loading, busy].some(Boolean)}
            onClick={() => retry()}
          >
            {loading ? "正在重试…" : "重试模型"}
          </Button>
        </Alert>
      )}
      {!error && notice && (
        <p className="basis-full text-muted-foreground text-xs" role="status">
          {notice}
        </p>
      )}
    </>
  );
}
