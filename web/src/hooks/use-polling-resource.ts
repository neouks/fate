"use client";
import { useCallback, useState } from "react";
import { http } from "@/lib/api";
import { sameJson } from "@/lib/poll-data";
import { useVisiblePoll } from "./use-visible-poll";

/** Independent panels render as soon as ready; obsolete requests are cancelled. */
export function usePollingResource<T>(path: string | null, interval = 15_000) {
  const [state, setState] = useState<{ path: string; data?: T; error?: string }>();
  const read = useCallback(async (signal: AbortSignal) => {
    if (!path) return;
    try {
      const data = await http<T>(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
      if (signal.aborted) return;
      setState(old => old?.path === path && !old.error && sameJson(old.data, data) ? old : { path, data });
    } catch (error) {
      if (!signal.aborted) {
        setState(old => ({ ...(old?.path === path ? old : {}), path, error: (error as Error).message }));
      }
    }
  }, [path]);
  useVisiblePoll(read, interval, !!path);
  const current = state?.path === path ? state : undefined;
  return { data: current?.data, error: current?.error, loading: !!path && !current?.data && !current?.error };
}
