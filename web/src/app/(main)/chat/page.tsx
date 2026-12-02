"use client";

import { useEffect, useState } from "react";

import Link from "next/link";

import { ArrowLeft, RefreshCw } from "lucide-react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { auth } from "@/lib/auth";
import { entryAwareFetch } from "@/lib/http-auth";
import { MOCK } from "@/lib/mock/enabled";

export default function ChatPage() {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [revision, refresh] = useState(0);
  const connectionLabel = error ? "连接失败" : "正在启动 pi-web…";
  useEffect(() => {
    void revision;
    if (MOCK) return;
    const controller = new AbortController();
    setReady(false);
    setError("");
    const token = auth.getToken();
    // The iframe and its native EventSources use the existing FATE login cookie.
    if (token) auth.setToken(token);
    void entryAwareFetch("/pi-web/api/web-auth", {
      signal: controller.signal,
      headers: token ? { "X-Series-Token": token } : {},
    })
      .then(async (response) => {
        if (!response.ok) {
          const body = await response.json().catch(() => null);
          throw new Error(body?.error ?? `pi-web 加载失败（${response.status}）`);
        }
        if (!controller.signal.aborted) setReady(true);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "pi-web 加载失败");
      });
    return () => controller.abort();
  }, [revision]);

  return (
    <main className="flex h-dvh min-h-0 flex-col">
      <header className="flex shrink-0 items-center gap-3 border-b px-3 py-2">
        <Button variant="ghost" size="sm" asChild>
          <Link href="/function/tasks">
            <ArrowLeft data-icon="inline-start" />
            返回
          </Link>
        </Button>
        <span role="status" className="flex-1 text-sm">
          {ready || MOCK ? "PI 对话" : connectionLabel}
        </span>
        {error && (
          <Button variant="outline" size="sm" onClick={() => refresh((n) => n + 1)}>
            <RefreshCw data-icon="inline-start" />
            重试
          </Button>
        )}
      </header>
      {(MOCK || error) && (
        <Alert variant={error ? "destructive" : "default"} className="m-3 w-auto">
          <AlertDescription>
            {MOCK ? "Mock 模式不启动 PI。请在连接后端服务的环境中使用对话与历史管理。" : error}
          </AlertDescription>
        </Alert>
      )}
      {ready && (
        <iframe
          title="PI 对话与会话管理"
          src="/pi-web/"
          className="min-h-0 w-full flex-1 border-0"
          allow="clipboard-read; clipboard-write; fullscreen"
        />
      )}
    </main>
  );
}
