'use client';

import { useEffect, useRef, useState } from 'react';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { ssh, type SshSession } from '@/lib/ssh';

export function SshTerminal({ id, visible, onState }: {
  id: string; visible: boolean; onState: (id: string, update: Partial<SshSession>) => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const [status, setStatus] = useState('正在连接终端…');

  useEffect(() => {
    if (!visible || !element.current) return;
    const frame = requestAnimationFrame(() => {
      fitRef.current?.fit();
    });
    return () => cancelAnimationFrame(frame);
  }, [visible]);

  useEffect(() => {
    const container = element.current;
    if (!container) return;
    let disposed = false;
    let socket: WebSocket | undefined;
    let terminal: Terminal | undefined;
    let observer: ResizeObserver | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let retryStarted = 0;
    let disabled = false;
    let attached = false;
    const send = (message: object) => {
      if (attached && socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < 128 * 1024) socket.send(JSON.stringify(message));
    };
    const updateSize = () => {
      if (!terminal || !container.clientWidth || !container.clientHeight) return;
      fitRef.current?.fit();
      send({ type: 'resize', rows: terminal.rows, cols: terminal.cols });
    };
    const markClosed = (message?: string) => {
      disabled = true;
      onState(id, { status: message ? 'error' : 'closed', error: message });
    };
    const reconnect = () => {
      if (disposed || disabled) return;
      retryStarted ||= Date.now();
      if (Date.now() - retryStarted >= 60_000) { markClosed('终端恢复超时，请重新连接'); return; }
      setStatus('连接中断，正在恢复…');
      retry = setTimeout(() => void connect(), 1500);
    };
    async function connect() {
      try {
        const next = await ssh.terminal(id);
        if (disposed || disabled) { next.close(); return; }
        socket = next;
        next.binaryType = 'arraybuffer';
        next.onmessage = event => {
          if (event.data instanceof ArrayBuffer) terminal?.write(new Uint8Array(event.data));
          else {
            const notice = JSON.parse(String(event.data));
            if (notice.type === 'attached') {
              attached = true;
              retryStarted = 0;
              terminal?.reset();
              setStatus('终端已连接');
              updateSize();
            } else if (notice.type === 'closed') markClosed(notice.error);
          }
        };
        next.onclose = () => { attached = false; reconnect(); };
      } catch (error) {
        if (disposed) return;
        if ([401, 404, 409].includes((error as { status?: number }).status ?? 0)) {
          try {
            const state = await ssh.getSession(id);
            if (state.status === 'closed' || state.status === 'error') { markClosed(state.error); return; }
          } catch (stateError) {
            if ([401, 404].includes((stateError as { status?: number }).status ?? 0)) { markClosed('SSH 会话已过期'); return; }
          }
        }
        reconnect();
      }
    }
    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
      if (disposed) return;
      const fontFamily = getComputedStyle(document.body).getPropertyValue('--font-jetbrains-mono').trim();
      terminal = new Terminal({ fontSize: 13, scrollback: 3000, cursorBlink: true, fontFamily: `${fontFamily || 'ui-monospace'}, SFMono-Regular, Menlo, monospace`,
        theme: { background: '#0e141c', foreground: '#e0e7ef', cursor: '#d6e7ff' } });
      const fit = new FitAddon();
      fitRef.current = fit;
      terminal.loadAddon(fit);
      terminal.open(container);
      terminal.onData(data => {
        for (let start = 0; start < data.length; start += 16000) send({ type: 'input', data: data.slice(start, start + 16000) });
      });
      observer = new ResizeObserver(updateSize);
      observer.observe(container);
      await connect();
    })().catch(() => { if (!disposed) markClosed('终端组件加载失败'); });
    return () => {
      disposed = true;
      clearTimeout(retry);
      socket?.close();
      observer?.disconnect();
      terminal?.dispose();
      fitRef.current = null;
    };
  }, [id, onState]);

  return <div className={visible ? 'flex min-h-0 flex-1 flex-col gap-2' : 'hidden'}>
    <p role="status" className="text-xs text-muted-foreground">{status}</p>
    <div className="overflow-hidden rounded-md bg-[#0e141c] p-2">
      <div ref={element} className="h-[min(60vh,650px)] min-h-64 w-full" aria-label="SSH 终端视图" />
    </div>
  </div>;
}
