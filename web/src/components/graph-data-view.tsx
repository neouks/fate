"use client";

import * as React from "react";

import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

const labels = new Map(
  Object.entries({
    summary: "摘要",
    evidence: "证据",
    detail: "详情",
    scope: "适用范围",
    tested: "已验证",
    not_tested: "未验证",
    limitations: "限制条件",
    observation_type: "观察类型",
    confidence: "置信度",
    payload: "节点数据",
    state: "状态",
    type: "类型",
    origin: "来源",
    priority: "优先级",
    ts: "时间",
    asset_ids: "关联资产",
    from_intent: "来源意图",
    follow_up: "后续线索",
    writeback: "写回记录",
  }),
);

function Fields({ value, depth = 0 }: { value: unknown; depth?: number }) {
  // Node payloads can themselves be JSON strings. Decode only in the field view;
  // the JSON tab and copy action retain the original representation.
  if (typeof value === "string" && /^[[{]/.test(value.trim())) {
    try {
      const nested: unknown = JSON.parse(value);
      if (nested !== null && typeof nested === "object") return <Fields value={nested} depth={depth} />;
    } catch {
      /* Plain text is displayed verbatim. */
    }
  }
  if (value === null) return <span className="text-muted-foreground">null</span>;
  if (typeof value !== "object") return <>{String(value)}</>;
  const entries = Object.entries(value);
  if (!entries.length) return <span className="text-muted-foreground">{Array.isArray(value) ? "[]" : "{}"}</span>;
  return (
    <dl className="graph-data-fields">
      {entries.map(([key, child]) => (
        <div className="graph-data-field" key={key}>
          <dt>
            {labels.get(key) ?? key}
            {labels.get(key) && <span className="block font-mono text-[10px]">{key}</span>}
          </dt>
          <dd>
            {child !== null && typeof child === "object" ? (
              <details open={depth < 1}>
                <summary>{Array.isArray(child) ? `${child.length} 项` : `${Object.keys(child).length} 个字段`}</summary>
                {depth < 8 ? (
                  <Fields value={child} depth={depth + 1} />
                ) : (
                  <pre className="whitespace-pre-wrap break-words">{JSON.stringify(child, null, 2)}</pre>
                )}
              </details>
            ) : (
              <Fields value={child} depth={depth + 1} />
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Only complete JSON is parsed. Fragments keep original characters and offsets. */
export function GraphDataView({ text, partial = false }: { text: string; partial?: boolean }) {
  const [mode, setMode] = React.useState("fields");
  const parsed = React.useMemo(() => {
    if (partial) return { valid: false, value: null };
    try {
      return { valid: true, value: JSON.parse(text) };
    } catch {
      return { valid: false, value: null };
    }
  }, [text, partial]);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {parsed.valid && (
        <ToggleGroup
          type="single"
          size="sm"
          className="goal-completion-control self-start"
          value={mode}
          onValueChange={(v) => {
            if (v) setMode(v);
          }}
          aria-label="原始数据展示方式"
        >
          <ToggleGroupItem value="fields">字段视图</ToggleGroupItem>
          <ToggleGroupItem value="json">JSON</ToggleGroupItem>
        </ToggleGroup>
      )}
      {parsed.valid && mode === "fields" ? (
        <Fields value={parsed.value} />
      ) : (
        <pre className="max-w-full whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-4 font-mono text-xs leading-relaxed [overflow-wrap:anywhere]">
          {parsed.valid ? JSON.stringify(parsed.value, null, 2) : text}
        </pre>
      )}
    </div>
  );
}
