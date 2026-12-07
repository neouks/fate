import { createBashToolDefinition, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { resolveShell } from '../config/execution.js';

/** The model supplies a complete command; execution policy belongs to the operator. */
export const BASH_COMMAND_SCHEMA = {
  type: 'object',
  properties: { command: { type: 'string', minLength: 1, description: '完整 Bash 命令行，可包含管道、重定向或多行脚本。' } },
  required: ['command'],
  additionalProperties: false,
};

export function bashTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 100 || value > 300_000) {
    throw new Error('超时时间必须为 100～300000 毫秒的整数');
  }
  return value;
}

export function bashCommand(args: Record<string, unknown>): string {
  if (typeof args.command !== 'string' || !args.command.trim()) throw new Error('请填写完整 Bash 命令行');
  if (Object.keys(args).some(key => key !== 'command')) throw new Error('Bash 调用只接受 command 参数，超时由工具配置控制');
  return args.command;
}

export function bashDescription(description: string, spec: Record<string, unknown>): string {
  return `${description.trim()}\n何时调用：${String(spec.when_to_use ?? '').trim()}\n使用 Bash 执行完整 command；超时 ${bashTimeout(spec.timeout_ms)} 毫秒。`;
}

/** Both the test endpoint and agents use PI's process lifecycle and output handling. */
export function customBashExecutor(cwd: string, env: Record<string, string>): ToolDefinition {
  const shell = resolveShell(process.platform === 'win32' ? 'gitbash' : 'bash');
  return createBashToolDefinition(cwd, {
    shellPath: shell.path,
    spawnHook: context => ({ ...context, env: { ...context.env, ...env } }),
  }) as unknown as ToolDefinition;
}
