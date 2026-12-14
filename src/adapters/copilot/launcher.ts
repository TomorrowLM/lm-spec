import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { delay, defaultSpawn } from '../shared/process.ts';

function resolveWindowsCodeCli(command: string): { executable: string; cli: string } | undefined {
  if (process.platform !== 'win32') return undefined;
  const name = path.basename(command).toLowerCase();
  if (name !== 'code' && name !== 'code.cmd') return undefined;
  const shim = name === 'code.cmd' && path.isAbsolute(command)
    ? command
    : path.isAbsolute(command)
      ? undefined
      : (process.env.PATH ?? '').split(path.delimiter).map(directory => path.join(directory, 'code.cmd')).find(existsSync);
  if (!shim || !existsSync(shim)) return undefined;
  try {
    const targets = [...readFileSync(shim, 'utf8').matchAll(/"%~dp0([^"]+)"/gi)].map(([, target]) => target);
    const base = path.dirname(shim);
    const executable = targets.filter(target => /\.exe$/i.test(target)).map(target => path.resolve(base, target)).find(existsSync);
    const cli = targets.filter(target => /(?:^|[\\/])cli\.js$/i.test(target)).map(target => path.resolve(base, target)).find(existsSync);
    return executable && cli ? { executable, cli } : undefined;
  } catch { return undefined; }
}

export function resolveCodeCommand(configured?: string): string {
  return (process.env.LM_SPEC_CODE_CLI || process.env.CODE_CLI || configured || 'code').trim();
}

export async function launchCopilot(request: { command: string; args: string[]; workspaceRoot: string }): Promise<{ pid?: number }> {
  const code = resolveWindowsCodeCli(request.command);
  const child = code
    ? spawn(code.executable, [code.cli, ...request.args], { cwd: request.workspaceRoot, detached: true, stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
    : defaultSpawn(request.command, request.args, request.workspaceRoot, false);
  let close: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  child.once('close', (code, signal) => { close = { code, signal }; });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', error => reject(new Error(`无法启动 VS Code CLI：${error.message}`)));
  });
  child.unref();
  await delay(800);
  if (close && (close.code !== 0 || close.signal)) throw new Error(`VS Code CLI 启动后异常退出（${close.signal ? `信号 ${close.signal}` : `退出码 ${close.code}`}）`);
  return { pid: child.pid };
}
