import type { ComponentPropsWithRef } from "react";
import { Badge } from "@/components/ui/badge";
import { cacheHitRate, type cacheSample, formatTokenCount, tokenSummaryMetrics } from "@/lib/token-usage";
import type { TokenTotal } from "@/lib/types";
import { cn } from "@/lib/utils";

type TokenSummaryProps = ComponentPropsWithRef<"span"> & {
  usage: Pick<TokenTotal, "input_tokens" | "cache_read_tokens" | "output_tokens">;
};

export function TokenSummary({ usage, className, ...props }: TokenSummaryProps) {
  return (
    <span className={cn("inline-flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground", className)} {...props}>
      {tokenSummaryMetrics(usage).map(({ key, label, shortLabel, value }) => (
        <span key={key} className="inline-flex items-center gap-1 whitespace-nowrap tabular-nums">
          <span title={label}>{shortLabel}</span>
          <Badge variant="secondary" title={value?.toLocaleString("zh-CN")}>
            {value === null ? "未知" : formatTokenCount(value)}
          </Badge>
        </span>
      ))}
    </span>
  );
}

export function CacheHitValue({ sample, decimals }: { sample: ReturnType<typeof cacheSample>; decimals?: number }) {
  const rate = cacheHitRate(sample, decimals);
  return (
    <span title={rate.title} className="inline-flex flex-wrap items-baseline justify-end gap-x-1 tabular-nums">
      <span className={cn("font-medium", rate.percent === null ? "text-muted-foreground" : "text-(--status-success)")}>
        {rate.label}
      </span>
      {rate.partial && <span className="text-xs text-muted-foreground">已计量</span>}
    </span>
  );
}
