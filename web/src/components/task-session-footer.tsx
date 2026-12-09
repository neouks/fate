"use client";

import { SessionControls } from "@/components/session-controls";

type TaskSessionFooterProps = {
  taskId: string;
  session: string;
  running: boolean;
  readOnly?: boolean;
};

export function TaskSessionFooter({ taskId, session, running, readOnly = false }: TaskSessionFooterProps) {
  return <SessionControls target={{ taskId, session }} running={running} disabled={readOnly} />;
}
