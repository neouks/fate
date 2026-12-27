import { createHash } from 'node:crypto';
import { mkdir, realpath, stat, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Database } from '../db/index.js';
import { acquireNativeWriter } from '../agent/native-run-session.js';
import { recoverPlannerActiveSession } from '../agent/planner-active-session.js';
import { systemRolePrompt } from '../agent/prompts.js';
import { skillDir } from '../config/index.js';
import { resolveModelProfiles } from '../pi/modelResolver.js';
import { NATIVE_TOOLS } from '../agent/native-tools.js';
import { applyToolBindings } from '../agent/tool-bindings.js';
import { IndependentPool, IndependentSession, type ChatSettings, type ChatProject } from '../pi/independent-session.js';
import type { ModelResolver } from './engine.js';

const invalid = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const inside = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
};
export const independent = (row: Record<string, unknown>) => row.agent_key === 'pi' && row.task_id == null;
export function workspaceRoots() {
  return (
    process.env.FATE_PI_WORKSPACE_ROOTS?.split(path.delimiter) ?? [
      path.join(homedir(), 'Projects'),
      path.join(homedir(), 'Documents', 'GitHub'),
    ]
  ).filter((p) => path.isAbsolute(p) && path.parse(p).root !== p);
}
async function workspace(requested: string) {
  if (!path.isAbsolute(requested) || requested.includes('\0')) throw invalid('请填写服务所在电脑上的项目绝对路径');
  const file = await realpath(requested).catch(() => undefined);
  const roots = await Promise.all(workspaceRoots().map((p) => realpath(p).catch(() => undefined)));
  if (!file || !roots.some((root) => root && inside(root, file)) || !(await stat(file)).isDirectory())
    throw invalid('目录不存在或不在允许的项目目录内');
  return file;
}
export async function chatOptions(input: unknown): Promise<ChatSettings> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('无效的 PI 会话设置');
  const { mode, prompt, workspace: dir, context } = input as ChatSettings;
  if (!['native', 'append', 'custom'].includes(mode)) throw invalid('请选择提示词模式');
  if (mode !== 'native' && (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32000))
    throw invalid('提示词需要 1 至 32000 个字符');
  if (dir !== undefined && typeof dir !== 'string') throw invalid('项目路径无效');
  if (context !== undefined && (typeof context !== 'boolean' || (context && !dir))) throw invalid('项目说明仅可在已选择的项目目录中启用');
  return {
    mode,
    prompt: mode === 'native' ? undefined : prompt,
    workspace: dir ? await workspace(dir) : undefined,
    context: context === true,
  };
}
async function projectFor(folder: string, settings: ChatSettings): Promise<ChatProject> {
  if (!settings.workspace) return { cwd: folder };
  const cwd = await workspace(settings.workspace);
  if (cwd !== settings.workspace) throw invalid('项目目录已变化，请重新选择');
  if (!settings.context) return { cwd };
  const file = path.join(cwd, 'AGENTS.md');
  const resolved = await realpath(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
  });
  if (!resolved) return { cwd };
  const info = await stat(resolved);
  if (!inside(cwd, resolved) || !info.isFile() || info.size > 128 * 1024)
    throw invalid('AGENTS.md 必须是项目内不超过 128 KB 的文件');
  return { cwd, instructions: { path: resolved, content: await readFile(resolved, 'utf8') } };
}
function textOf(entry: SessionEntry) {
  if (entry.type !== 'message') return;
  const m = entry.message;
  if (m.role !== 'user' && m.role !== 'assistant') return;
  const text =
    typeof m.content === 'string'
      ? m.content
      : m.content
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('\n');
  return { id: entry.id, role: m.role, text };
}

export class IndependentChats {
  private pool = new IndependentPool();
  private live = new Map<number, IndependentSession>();
  constructor(
    private db: Database,
    private dataDir: string,
    private resolve: ModelResolver,
  ) {}
  private folder(id: number) {
    return path.join(this.dataDir, 'conversations', String(id));
  }
  async settings(row: Record<string, unknown>): Promise<ChatSettings> {
    if (row.pi_options) return row.pi_options as ChatSettings;
    const prompt = await systemRolePrompt(this.db, 'pi');
    return prompt ? { mode: 'custom', prompt } : { mode: 'native' };
  }
  private async configuration(row: Record<string, unknown>) {
    const id = Number(row.id);
    const settings = await this.settings(row);
    const project = await projectFor(row.pi_options ? path.join(this.folder(id), 'workspace') : this.folder(id), settings);
    const scope = { conversationID: id, profileID: Number(row.llm_profile_id) || undefined };
    const model = await resolveModelProfiles(this.db, 0, 'pi', scope);
    if (!model.resolution.available) throw invalid(model.resolution.reason ?? '当前模型不可用');
    const tools = (await applyToolBindings(this.db, 'pi', NATIVE_TOOLS.map((name) => ({ name })))).map((t) => t.name);
    return { settings, project, scope, model, tools, agentDir: path.join(this.dataDir, 'pi-agent') };
  }
  async systemPrompt(id: number) {
    const row = (await this.db.query(
      "SELECT id,pi_options,llm_profile_id FROM conversations WHERE id=$1 AND agent_key='pi' AND task_id IS NULL",
      [id],
    )).rows[0];
    if (!row) throw invalid('仅支持独立 PI 会话', 404);
    const active = this.live.get(id);
    const prompt = active?.systemPrompt;
    if (active && prompt !== undefined) return { prompt, mode: active.settings.mode, source: 'live' };
    const { settings, project, scope, tools, agentDir } = await this.configuration(row);
    const preview = new IndependentSession(await this.resolve(0, 'pi', scope), settings, project);
    return { prompt: await preview.previewPrompt(agentDir, tools), mode: settings.mode, source: 'preview' };
  }
  async open(row: Record<string, unknown>, signal: AbortSignal) {
    if (!independent(row)) throw invalid('该会话不支持 PI 独立模式');
    const id = Number(row.id),
      file = path.join(this.folder(id), 'session.jsonl');
    const release = await acquireNativeWriter(this.db, file, signal);
    let chat: IndependentSession | undefined;
    try {
      // Finish a pending legacy archive before opening its canonical JSONL directly.
      if (!row.pi_options) await recoverPlannerActiveSession(file);
      const { settings, project, scope, model, tools, agentDir } = await this.configuration(row);
      if (!settings.workspace) await mkdir(project.cwd, { recursive: true });
      const key = createHash('sha256')
        .update(JSON.stringify([settings, project, tools, model.profiles, row.thinking_level]))
        .digest('hex');
      chat = (await this.pool.take(id, file, key)) ?? new IndependentSession(await this.resolve(0, 'pi', scope), settings, project);
      const active = chat;
      this.live.set(id, active);
      const options = {
        ...active.source,
        independent: active,
        nativeMinimal: true,
        signal,
        cwd: project.cwd,
        agentDir,
        resumeSessionPath: file,
        skillsDir: skillDir(),
        systemPrompt: settings.prompt,
        toolAllowlist: tools,
      };
      return {
        options,
        close: async (ok: boolean) => {
          this.live.delete(id);
          try {
            if (ok && !signal.aborted) await this.pool.put(id, file, key, active);
            else await active.close();
          } finally {
            await release();
          }
        },
      };
    } catch (error) {
      try {
        await chat?.close();
      } finally {
        await release();
      }
      throw error;
    }
  }
  drop(id: number) {
    return this.pool.drop(id);
  }
  shutdown() {
    return this.pool.close();
  }

  // Fork immediately before a user input, exactly as the SDK fork selector does.
  // Use a separate manager: createBranchedSession changes the calling manager.
  async branch(id: number, entryID?: string) {
    if (!Number.isSafeInteger(id) || id < 1) throw invalid('会话编号无效');
    const file = path.join(this.folder(id), 'session.jsonl');
    let destination: string | undefined;
    try {
      return await this.db.transaction(async (tx) => {
        const row = (
          await tx.query("SELECT * FROM conversations WHERE id=$1 AND agent_key='pi' AND task_id IS NULL FOR UPDATE", [id])
        ).rows[0];
        if (!row) throw invalid('仅支持独立 PI 会话', 404);
        if (
          (
            await tx.query(
              `SELECT 1 FROM conversation_runs WHERE conversation_id=$1 AND status IN ('queued','running')
          UNION ALL SELECT 1 FROM runtime_session_leases WHERE key=ANY($2::text[]) AND expires_at>now()`,
              [id, [`conversation:${id}`, `compact:conversation:${id}`]],
            )
          ).rowCount
        )
          throw invalid('请等待对话或压缩结束后再创建分支', 409);
        if (!(await stat(file).catch(() => null))) throw invalid('会话暂无历史消息', 409);
        const manager = SessionManager.open(file, this.folder(id));
        const branch = manager.getBranch();
        if (entryID === undefined)
          return {
            points: branch.flatMap((e) => {
              const item = textOf(e);
              return item?.role === 'user' ? [{ id: item.id, text: item.text.slice(0, 160) }] : [];
            }),
          };
        const index = branch.findIndex((e) => e.id === entryID);
        const point = index >= 0 ? textOf(branch[index]!) : undefined;
        if (point?.role !== 'user') throw invalid('分支起点无效');
        const settings = await this.settings(row);
        const copy = (
          await tx.query(
            `INSERT INTO conversations(agent_key,title,llm_profile_id,thinking_level,pi_options,parent_conversation_id)
          VALUES ('pi',left($1,120),$2,$3,$4,$5) RETURNING *`,
            ['分支 · ' + row.title, row.llm_profile_id, row.thinking_level, settings, id],
          )
        ).rows[0]!;
        const folder = this.folder(Number(copy.id));
        const history = branch.slice(0, index);
        if (history.some((e) => e.type === 'message' && e.message.role === 'user')) {
          const fork = SessionManager.open(file, folder, settings.workspace ?? path.join(folder, 'workspace'));
          const result = fork.createBranchedSession(history.at(-1)!.id);
          if (!result) throw new Error('PI 没有生成分支文件');
          const target = path.join(folder, 'session.jsonl');
          await rename(result, target);
          destination = target;
          await tx.query('UPDATE conversations SET session_file=$2 WHERE id=$1', [copy.id, destination]);
          const messages = history.flatMap((e) => {
            const item = textOf(e);
            return item?.text ? [{ role: item.role, body: item.text }] : [];
          });
          for (let offset = 0; offset < messages.length; offset += 100)
            await tx.query(
              `INSERT INTO conversation_activities(conversation_id,worker,kind,summary,detail,metadata)
            SELECT $1,role,role,left(body,1000),body,jsonb_build_object('inherited',true)
            FROM jsonb_to_recordset($2::jsonb) AS x(role text,body text)`,
              [copy.id, JSON.stringify(messages.slice(offset, offset + 100))],
            );
        }
        // Drop only the host-generated attachment suffix from the editable text.
        const draft = point.text.replace(/\n\n附件 [^\n]+ ref=attachment:[^\s]+ sha256=[a-f0-9]{64} 文件路径=[\s\S]*$/u, '');
        return { conversation: copy, draft };
      });
    } catch (error) {
      if (destination) await rm(destination, { force: true });
      throw error;
    }
  }
}
