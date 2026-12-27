import {guardRecovery,isCompactionAllowed} from '../agent/context-policy.js';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
import type { AgentRunnerOptions } from './runner.js';
import type { ModelSource } from '../agent/roles.js';
import { SDK_NATIVE_TOOLS, NATIVE_TOOLS } from '../agent/native-tools.js';

export interface ChatSettings {
  mode: 'native' | 'append' | 'custom';
  prompt?: string;
  workspace?: string;
  context?: boolean;
}
export type ChatProject = { cwd: string; instructions?: { path: string; content: string } };
type Turn = { options: AgentRunnerOptions; drain: () => Promise<void>; requests: number };
const conflict = () => Object.assign(new Error('当前回复已经结束或尚未开始，请正常发送消息'), { statusCode: 409 });

// Only the SDK session survives a turn. Never retain the old lease, signal,
// event sink, access checks or request ledger through an extension closure.
export class IndependentSession {
  private session?: AgentSession;
  private turn?: Turn;
  constructor(
    readonly source: ModelSource,
    readonly settings: ChatSettings,
    readonly project: ChatProject,
  ) {}
  private current() {
    if (!this.turn) throw conflict();
    this.turn.options.signal?.throwIfAborted();
    return this.turn;
  }
  private readonly host: ExtensionFactory = (pi) => {
    pi.on('tool_call', async (event, ctx) => {
      try {
        const { options, drain } = this.current();
        await drain();
        if (!options.guard || !options.toolAllowlist?.includes(event.toolName)) return { block: true, reason: '该工具未授权' };
        try {
          await options.toolAuthorizationGuard?.(event.toolName);
        } catch (error) {
          return { block: true, terminate: false, reason: String(error) };
        }
        const decision = await options.guard({
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          args: event.input as Record<string, unknown>,
          signal: ctx.signal,
        });
        this.current();
        if (decision?.block) return { block: true, reason: decision.reason ?? '操作未获授权' };
      } catch (error) {
        return { block: true, terminate: true, reason: String(error) };
      }
    });
    pi.on('turn_start', async (_event, ctx) => {
      const turn = this.turn;
      if (!turn || turn.options.signal?.aborted) {
        ctx.abort();
        return;
      }
      if (turn.options.maxTurns && turn.requests >= turn.options.maxTurns) {
        ctx.abort();
        return;
      }
      try {
        await turn.drain();
      } catch {
        ctx.abort();
        return;
      }
      turn.requests++;
    });
    pi.on('message_end', async (event) => {
      if (event.message.role !== 'assistant' || !this.turn || !this.session) return;
      await guardRecovery(this.turn.options,this.session.settingsManager,event.message.stopReason);
      await this.turn.options.modelPolicy?.onResponse(event.message);
    });
    pi.on('session_before_compact', async () => {
      const turn = this.turn;
      if(!turn || turn.options.signal?.aborted || !await isCompactionAllowed(turn.options))return {cancel:true};
      turn.options.modelPolicy?.setPurpose?.('compaction', {
        start: () => {
          turn.requests++;
        },
        payload: () => {},
        response: () => {},
      });
    });
    pi.on('session_compact_failed', () => {
      this.turn?.options.modelPolicy?.setPurpose?.('conversation');
    });
    pi.on('session_compact', () => {
      this.turn?.options.modelPolicy?.setPurpose?.('conversation');
    });
    pi.on('agent_before_settle', async (event, ctx) => {
      const turn = this.turn;
      if (!turn) return;
      try {
        await turn.drain();
      } catch {
        ctx.abort();
        return;
      }
      if (
        event.outcome === 'error' &&
        !turn.options.signal?.aborted &&
        (await turn.options.modelPolicy?.failover(turn.options.signal))
      ) {
        return {
          continue: true,
          entries: [
            { type: 'custom_message', customType: 'model_failover', display: false, content: '已切换备用模型，请接续上一次回复。' },
          ],
        };
      }
    });
  };
  async attach(options: AgentRunnerOptions, drain: () => Promise<void>) {
    if (this.turn || !options.resumeSessionPath) throw conflict();
    this.turn = { options, drain, requests: 0 };
    options.modelPolicy?.setPurpose?.('conversation');
    if (this.session) {
      this.session.settingsManager.applyOverrides({compaction:{enabled:true,...options.compactionSettings}});
      return this.session;
    }
    const file = options.resumeSessionPath;
    this.session = await this.createSession(options, SessionManager.open(file, path.dirname(file), this.project.cwd));
    await this.session.bindExtensions({});
    return this.session;
  }
  get systemPrompt() {
    return this.session?.systemPrompt;
  }
  // Render with PI's own tool snippets and prompt sections, without opening
  // the conversation file, claiming its writer or starting an agent turn.
  async previewPrompt(agentDir: string, toolAllowlist: string[]) {
    const session = await this.createSession({ ...this.source, agentDir, toolAllowlist }, SessionManager.inMemory(this.project.cwd));
    try {
      return session.systemPrompt;
    } finally {
      session.dispose();
    }
  }
  private async createSession(
    options: ModelSource & Pick<AgentRunnerOptions, 'agentDir' | 'toolAllowlist' | 'compactionSettings'>,
    sessionManager: SessionManager,
  ) {
    const names = NATIVE_TOOLS.filter((n) => options.toolAllowlist?.includes(n));
    const { cwd, instructions } = this.project;
    const { mode, prompt } = this.settings;
    const settingsManager = SettingsManager.inMemory({
      defaultTools: names,
      cacheWarming: 'off',
      retry: options.modelPolicy?.retrySettings?.() ?? { enabled: true },
      compaction: { enabled: true, ...options.compactionSettings },
    });
    // Prompt strings are literals, never filenames. No implicit discovery of
    // executable project/global extensions or instructions outside the trust root.
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: options.agentDir,
      settingsManager,
      noExtensions: true,
      noThemes: true,
      noSkills: true,
      noPromptTemplates: true,
      noContextFiles: true,
      systemPrompt: '',
      appendSystemPrompt: [],
      extensionFactories: [this.host],
      systemPromptOverride: () => (mode === 'custom' ? prompt : undefined),
      appendSystemPromptOverride: () => (mode === 'append' && prompt ? [prompt] : []),
      agentsFilesOverride: () => ({ agentsFiles: instructions ? [instructions] : [] }),
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir: options.agentDir,
      settingsManager,
      resourceLoader: loader,
      modelRuntime: options.modelRuntime,
      model: options.model,
      thinkingLevel: options.thinkingLevel,
      sessionManager,
      tools: names,
      excludeTools: SDK_NATIVE_TOOLS.filter((name) => !names.includes(name)),
    });
    return session;
  }
  async detach() {
    this.turn?.options.modelPolicy?.setPurpose?.('conversation');
    this.turn = undefined;
    this.session?.clearQueue();
  }
  get reusable() {
    return !!this.session?.isIdle && !this.turn;
  }
  async close() {
    const session = this.session;
    this.session = undefined;
    try {
      await session?.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    } finally {
      session?.dispose();
      this.turn = undefined;
    }
  }
}

async function revision(file: string) {
  const info = await stat(file, { bigint: true }).catch(() => undefined);
  return info && [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}
type Idle = { chat: IndependentSession; key: string; stamp: string; timer: NodeJS.Timeout };
// Only idle sessions are cached. A file changed by manual compaction or
// another process always wins over an in-memory copy.
export class IndependentPool {
  private idle = new Map<number, Idle>();
  constructor(
    private ttl = 5 * 60_000,
    private limit = 8,
  ) {}
  async take(id: number, file: string, key: string) {
    const entry = this.idle.get(id);
    if (!entry) return;
    this.idle.delete(id);
    clearTimeout(entry.timer);
    if (entry.key === key && entry.stamp === (await revision(file))) return entry.chat;
    await entry.chat.close();
  }
  async put(id: number, file: string, key: string, chat: IndependentSession) {
    const stamp = await revision(file);
    if (!stamp || !chat.reusable) return chat.close();
    await this.drop(id);
    if (this.idle.size >= this.limit) await this.drop(this.idle.keys().next().value!);
    const timer = setTimeout(() => {
      if (this.idle.get(id)?.chat === chat) void this.drop(id).catch(() => {});
    }, this.ttl);
    timer.unref();
    this.idle.set(id, { chat, stamp, key, timer });
  }
  async drop(id: number) {
    const entry = this.idle.get(id);
    if (!entry) return;
    this.idle.delete(id);
    clearTimeout(entry.timer);
    await entry.chat.close();
  }
  async close() {
    await Promise.all([...this.idle.keys()].map((id) => this.drop(id)));
  }
}
