import {TOKEN_SUMMARY_LABELS} from "@/lib/token-usage";
import type {ChartConfig} from "@/components/ui/chart";
export const dailyTrendConfig = {
  input: { label: TOKEN_SUMMARY_LABELS.input, color: "hsl(217 91% 60%)" },
  cacheRead: { label: TOKEN_SUMMARY_LABELS.cacheRead, color: "hsl(160 60% 45%)" },
  output: { label: TOKEN_SUMMARY_LABELS.output, color: "hsl(263 70% 60%)" },
} satisfies ChartConfig;
