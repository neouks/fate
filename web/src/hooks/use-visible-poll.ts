"use client";
import { useEffect, useRef } from "react";

/** One in-flight read, including filter changes. Hidden tabs do not poll. */
export function useVisiblePoll(read: (signal: AbortSignal) => Promise<unknown>, interval: number, enabled = true) {
  const pending = useRef<Promise<unknown> | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = async () => {
      if (running || controller.signal.aborted || document.hidden) return;
      running = true;
      let promise: Promise<unknown> | undefined;
      try {
        if (pending.current) await pending.current.catch(() => {});
        if (controller.signal.aborted || document.hidden) return;
        promise = read(controller.signal);
        pending.current = promise;
        await promise;
      } catch {
        // The view owns error presentation.
      } finally {
        running = false;
        if (pending.current === promise) pending.current = null;
        if (!controller.signal.aborted && !document.hidden) timer = setTimeout(run, interval);
      }
    };

    const onVisibilityChange = () => {
      clearTimeout(timer);
      if (!document.hidden) void run();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    void run();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [read, interval, enabled]);
}
