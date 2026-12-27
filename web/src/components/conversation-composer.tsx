"use client";
import { ArrowUp } from "lucide-react";
import { createContext, type ComponentProps, type ReactNode, useState } from "react";

import { InputGroup, InputGroupAddon, InputGroupButton } from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";

export const ComposerBusyContext = createContext<((busy: boolean) => void) | null>(null);

export function ComposerSendButton({
  label,
  sending,
  steer = false,
  ...props
}: Pick<ComponentProps<typeof InputGroupButton>, "type" | "onClick" | "disabled"> & {
  label: string;
  sending: boolean;
  steer?: boolean;
}) {
  return (
    <InputGroupButton
      {...props}
      className="composer-send"
      size={steer ? "sm" : "icon-sm"}
      title={label}
      aria-label={label}
      aria-busy={sending}
    >
      {sending ? <Spinner /> : <ArrowUp aria-hidden="true" />}
      {steer && "纠偏"}
    </InputGroupButton>
  );
}

export function ConversationComposer({
  editor,
  actions,
  attachments,
  footer,
  notice,
  leading,
}: {
  editor: ReactNode;
  actions?: ReactNode;
  attachments?: ReactNode;
  footer?: ReactNode;
  notice?: ReactNode;
  leading?: ReactNode;
}) {
  const [compacting, setCompacting] = useState(false);
  const controls = (leading != null || footer != null) && (
    <div className="conversation-composer-footer">
      {leading}
      {footer}
    </div>
  );
  return (
    <ComposerBusyContext value={setCompacting}>
      <div className="conversation-composer" data-compacting={compacting}>
        {editor ? (
          <InputGroup className="composer-surface h-auto has-disabled:opacity-100">
            {attachments}
            <div className="composer-editor" inert={compacting}>
              {editor}
            </div>
            <InputGroupAddon align="block-end" className="composer-toolbar">
              {controls}
              {actions && (
                <div className="composer-actions" inert={compacting}>
                  {actions}
                </div>
              )}
            </InputGroupAddon>
          </InputGroup>
        ) : controls}
        {notice && <div className="conversation-composer-notice">{notice}</div>}
      </div>
    </ComposerBusyContext>
  );
}

/** Common conversation frame for main agent, planner and worker transcripts. */
export function ConversationPane({
  label,
  header,
  children,
}: {
  label: string;
  header: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={label}
      className="task-agent-conversation flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
    >
      <header className="conversation-pane-header">{header}</header>
      {children}
    </section>
  );
}
