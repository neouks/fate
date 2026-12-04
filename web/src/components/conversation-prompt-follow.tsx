"use client";

import * as React from "react";

import { useMessageScroller } from "@/components/ui/message-scroller";
import { turnID } from "@/lib/conversation-turns";
import { isSteering } from "@/lib/steering";
import type { Activity } from "@/lib/types";

export function ConversationPromptFollow({
  viewport,
  running,
  messages,
  locating,
}: {
  viewport: React.RefObject<HTMLDivElement | null>;
  running: boolean;
  messages: Activity[];
  locating?: boolean;
}) {
  const [prompt, setPrompt] = React.useState<string>();
  const pending = running
    ? messages.findLast((step) => step.seq < 0 && step.kind === "user" && !isSteering(step))
    : undefined;
  const pendingID = pending && turnID(pending);
  React.useLayoutEffect(() => {
    if (pendingID) setPrompt(pendingID);
  }, [pendingID]);
  const { scrollToEnd, scrollToMessage } = useMessageScroller();
  const anchored = React.useRef<string>(undefined);
  const finishedAnchor = React.useRef<string>(undefined);
  React.useEffect(() => {
    const node = viewport.current;
    if (!node || !prompt) return;
    const cancel = () => {
      finishedAnchor.current = prompt;
    };
    const onKey = (event: KeyboardEvent) => {
      if (
        ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key) &&
        event.target === node
      )
        cancel();
    };
    const onClick = (event: MouseEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest(
          ".conversation-process-trigger, .conversation-thinking-trigger, .conversation-tool-trigger",
        )
      )
        cancel();
    };
    const onPointer = (event: PointerEvent) => {
      if (event.target === node) cancel();
    };
    node.addEventListener("wheel", cancel, { passive: true });
    node.addEventListener("touchmove", cancel, { passive: true });
    node.addEventListener("keydown", onKey);
    node.addEventListener("click", onClick, true);
    node.addEventListener("pointerdown", onPointer);
    return () => {
      node.removeEventListener("wheel", cancel);
      node.removeEventListener("touchmove", cancel);
      node.removeEventListener("keydown", onKey);
      node.removeEventListener("click", onClick, true);
      node.removeEventListener("pointerdown", onPointer);
    };
  }, [prompt, viewport]);

  React.useLayoutEffect(() => {
    if (!prompt || !messages.length || finishedAnchor.current === prompt) return;
    if (locating) {
      finishedAnchor.current = prompt;
      return;
    }
    let settleFrame = 0;
    const frame = requestAnimationFrame(() => {
      if (finishedAnchor.current === prompt) return;
      const node = viewport.current;
      const tail = node?.querySelector("[data-message-scroller-spacer]")?.previousElementSibling;
      if (!node || !tail) return;
      if (running && anchored.current !== prompt) {
        if (scrollToMessage(`user:${prompt}`, { align: "start", behavior: "instant", scrollMargin: 0 })) {
          anchored.current = prompt;
          // Older off-screen rows can acquire their measured height after the jump.
          settleFrame = requestAnimationFrame(() => {
            if (finishedAnchor.current === prompt) return;
            scrollToMessage(`user:${prompt}`, { align: "start", behavior: "instant", scrollMargin: 0 });
          });
        }
        return;
      }
      // The native scroller initially anchors the prompt. Once the reply fills
      // the viewport, hand off to its normal follow-to-bottom mode.
      if (!running && anchored.current !== prompt) {
        finishedAnchor.current = prompt;
        return;
      }
      if (!running || tail.getBoundingClientRect().bottom > node.getBoundingClientRect().bottom) {
        finishedAnchor.current = prompt;
        scrollToEnd({ behavior: "auto" });
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(settleFrame);
    };
  }, [locating, messages, prompt, running, scrollToEnd, scrollToMessage, viewport]);
  return null;
}
