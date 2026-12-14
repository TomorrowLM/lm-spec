import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import path from 'node:path';
import type { ProcessOutcome } from '../contract.ts';

/** Trim only strings; adapter config may contain non-string values. */
export function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Same-workspace check; Windows paths are case-insensitive. */
export function sameWorkspace(left: unknown, right: unknown): boolean {
  const a = text(left);
  const b = text(right);
  if (!a || !b) return false;
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  return process.platform === 'win32' ? resolvedA.toLowerCase() === resolvedB.toLowerCase() : resolvedA === resolvedB;
}

export function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Await a host identity handshake without leaving a timeout timer behind. */
export async function withTimeout<T>(value: Promise<T | undefined> | undefined, ms: number): Promise<T | undefined> {
  if (!value) return undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      value,
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Terminate the host CLI and any wrapper-spawned descendants after a failed session handshake. */
export function terminateProcessTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid) {
    const killer = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `taskkill /pid ${child.pid} /t /f`], {
      stdio: 'ignore', windowsHide: true,
    });
    killer.unref();
    return;
  }
  child.kill('SIGTERM');
}

const cmdMeta = /[&|<>^\r\n]/;

export function quoteCmd(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

export function needsCmdShim(command: string): boolean {
  return process.platform === 'win32' && !/\.(exe|com)$/i.test(command);
}

/** Spawn host CLIs while preserving stdin and rejecting cmd.exe metacharacter injection. */
export function defaultSpawn(command: string, args: string[], workspaceRoot: string, withStdin: boolean, extraEnv?: Record<string, string>): ChildProcess {
  const options: SpawnOptions = withStdin
    ? { cwd: workspaceRoot, detached: false, stdio: ['pipe', 'pipe', 'pipe'] }
    : { cwd: workspaceRoot, detached: true, stdio: 'ignore' };
  if (extraEnv && Object.keys(extraEnv).length) options.env = { ...process.env, ...extraEnv };
  if (!needsCmdShim(command)) return spawn(command, args, options);
  if (args.some(arg => cmdMeta.test(arg))) {
    throw new Error(`Windows 下调用 ${command} 需经 cmd.exe，参数含换行或 & | < > ^ 会被重新解释。请将命令配置为真实 .exe，或注入适配器 launch。`);
  }
  const executable = /\s/.test(command) ? quoteCmd(command) : command;
  const quoteArgument = (arg: string) => /\s/.test(arg) ? quoteCmd(arg) : arg;
  const inner = [executable, ...args.map(quoteArgument)].join(' ');
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${inner}"`], { ...options, windowsVerbatimArguments: true });
}

export function collectOutcome(child: ChildProcess): Promise<ProcessOutcome> {
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', chunk => { stdout += String(chunk); });
  child.stderr?.on('data', chunk => { stderr += String(chunk); });
  return new Promise(resolve => {
    let settled = false;
    const done = (outcome: ProcessOutcome) => { if (!settled) { settled = true; resolve(outcome); } };
    child.once('error', error => done({ exitCode: 1, stdout, stderr: error.message }));
    child.once('close', code => done({ exitCode: code ?? 1, stdout, stderr }));
  });
}
