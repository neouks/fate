import { createBashToolDefinition, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { resolveShell } from '../config/execution.js';
import {access,stat} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';

export async function validateToolPath(value: unknown): Promise<string> {
  if (typeof value !== 'string' || !value || !path.isAbsolute(value) || value.includes('\0')) {
    throw new Error('请选择工具文件，路径必须为服务器上的绝对路径');
  }
  try {
    if (!(await stat(value)).isFile()) throw new Error('not a file');
    await access(value,constants.R_OK);
  } catch { throw new Error('工具文件不存在、不是普通文件或无法读取，请重新选择'); }
  return value;
}

/** Keep the command intact; expose the selected file as a safely quotable variable. */
export async function toolPathEnvironment(spec: Record<string,unknown>, env: Record<string,string>) {
  // Existing tools remain usable until the operator selects a path and saves.
  if (spec.tool_path === undefined || spec.tool_path === '') return env;
  return {...env,TOOL_PATH:await validateToolPath(spec.tool_path)};
}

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
  const location = typeof spec.tool_path === 'string' && spec.tool_path
    ? `\n工具绝对路径：${JSON.stringify(spec.tool_path)}。通过 "$TOOL_PATH" 引用此文件；脚本按用法指定解释器。` : '';
  return `${description.trim()}\n何时调用：${String(spec.when_to_use ?? '').trim()}${location}\n使用 Bash 执行完整 command；超时 ${bashTimeout(spec.timeout_ms)} 毫秒。`;
}

/** Both the test endpoint and agents use PI's process lifecycle and output handling. */
export function customBashExecutor(cwd: string, env: Record<string, string>): ToolDefinition {
  const shell = resolveShell(process.platform === 'win32' ? 'gitbash' : 'bash');
  return createBashToolDefinition(cwd, {
    shellPath: shell.path,
    spawnHook: context => ({ ...context, env: { ...context.env, ...env } }),
  }) as unknown as ToolDefinition;
}
