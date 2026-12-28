"use client";

import * as React from "react";
import { ClipboardCheckIcon } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { api } from "@/lib/api";
import type { PlannerIntentReview, PlannerIntentReviewDecision } from "@/lib/types";

export function PlannerIntentReviewCard({ task, review, onRefresh }: {
  task: string;
  review: PlannerIntentReview;
  onRefresh: () => void;
}) {
  const [saving, setSaving] = React.useState(false);
  const [resolved, setResolved] = React.useState(false);

  async function decide(decision: "confirmed" | "dismissed") {
    if (saving) return;
    setSaving(true);
    try {
      await api.decidePlannerIntentReview(task, review.id, decision);
      setResolved(true);
      toast.success(decision === "confirmed" ? "已记录复核确认" : "已忽略复核意图");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "提交复核决定失败");
    } finally {
      setSaving(false);
      onRefresh();
    }
  }

  if (resolved) return null;
  return (
    <div className="shrink-0 px-4 py-2">
      <Alert variant="notice">
        <ClipboardCheckIcon aria-hidden="true" />
        <AlertTitle>Planner 复核意图 · 待人工确认</AlertTitle>
        <AlertDescription>
          <p>{review.blocker}</p>
          <p><strong>建议下一步</strong>　{review.next_step}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => void decide("confirmed")}>
              确认复核建议
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => void decide("dismissed")}>
              忽略
            </Button>
            <span className="text-xs">确认仅记录复核决定，不会触发 Worker。</span>
          </div>
        </AlertDescription>
      </Alert>
    </div>
  );
}

export function PlannerIntentReviewHistory({ items }: { items: PlannerIntentReviewDecision[] }) {
  if (!items.length) return null;
  return (
    <Collapsible className="shrink-0 px-4 py-1">
      <CollapsibleTrigger asChild>
        <Button type="button" size="sm" variant="ghost">最近复核历史（{items.length}）</Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="max-h-56 overflow-y-auto divide-y rounded-md border px-3 text-sm">
          {items.map((item) => (
            <li key={item.id} className="flex flex-col gap-1 py-2">
              <span className="font-medium">{item.status === "confirmed" ? "已确认" : "已忽略"} · {new Date(item.decided_at).toLocaleString("zh-CN")}</span>
              <p className="text-muted-foreground">{item.blocker}</p>
              <p className="text-muted-foreground">{item.next_step}</p>
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}
