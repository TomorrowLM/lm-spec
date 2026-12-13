import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { AdapterKind, HostKind, AdapterCapabilities, AdapterOperation, AgentSession, DispatchRequest, ResumeRequest, ProcessOutcome, StartOutcome, BlockedOutcome, FailedOutcome, AdapterOutcome, CopilotLaunchRequest, CopilotLaunch, DshLaunchRequest, DshLaunch, LaunchHandle, CopilotAdapterOptions, DshAdapterOptions, AdapterOptions, AgentAdapter } from './types.ts';
export const operationLabels: Record<AdapterOperation, string> = {
  start: '启动任务',
  queryStatus: '查询状态',
  readResult: '读取结果',
  cancel: '取消执行',
  resume: '续接会话',
};

export const copilotCapabilities: AdapterCapabilities = { start: true, queryStatus: false, readResult: false, cancel: false, resume: false };
export const dshCapabilities: AdapterCapabilities = { start: true, queryStatus: true, readResult: true, cancel: false, resume: true };

export const copilotResumeReason =
  '无法确认按会话 ID 续接原 Copilot 聊天：code chat 没有公开稳定的续聊参数，' +
  '自动重发会新建聊天而不是返工原会话。请在原聊天中手工粘贴返工简报，或在实测确认后显式启用 supportsResume。';

export function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 同一目录判定：绝对化后比较，Windows 路径大小写不敏感。 */
export function sameWorkspace(left: unknown, right: unknown): boolean {
  const a = text(left);
  const b = text(right);
  if (!a || !b) return false;
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  return process.platform === 'win32'
    ? resolvedA.toLowerCase() === resolvedB.toLowerCase()
    : resolvedA === resolvedB;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveCodeCommand(configured?: string): string {
  // 本机环境变量可将项目通用的 `code` 配置覆盖为可直接启动的 VS Code CLI。
  const fromEnv = text(process.env.LM_SPEC_CODE_CLI) || text(process.env.CODE_CLI);
  return fromEnv || text(configured) || 'code';
}

export function resolveDshCommand(configured?: string): string {
  return text(configured) || text(process.env.LM_SPEC_DSH_CLI) || 'dsh';
}

// Windows 上 code/dsh 解析到 .cmd 垫片，直接 spawn 会 ENOENT（CVE-2024-27980 后 Node 拒绝无 shell 启动 .cmd/.ps1），
// 只能经 cmd.exe；cmd.exe 会重新解释命令行，因此参数含换行或 & | < > ^ 时内容会被截断或拆成多条命令。
const cmdMeta = /[&|<>^\r\n]/;

export function quoteCmd(value: string): string {
  return '"' + value.replace(/"/g, '\\"') + '"';
}

export function needsCmdShim(command: string): boolean {
  return process.platform === 'win32' && !/\.(exe|com)$/i.test(command);
}

function resolveWindowsCodeCli(command: string): { executable: string; cli: string } | undefined {
  if (process.platform !== 'win32') return undefined;
  const commandName = path.basename(command).toLowerCase();
  let shimPath: string | undefined;
  if (commandName === 'code' || commandName === 'code.cmd') {
    const candidate = commandName === 'code.cmd' && path.isAbsolute(command)
      ? command
      : (process.env.PATH ?? '').split(path.delimiter)
        .map(directory => path.join(directory, 'code.cmd'))
        .find(candidatePath => existsSync(candidatePath));
    if (candidate && existsSync(candidate)) shimPath = candidate;
  }
  if (!shimPath) return undefined;

  try {
    const shim = readFileSync(shimPath, 'utf8');
    const targets = [...shim.matchAll(/"%~dp0([^"]+)"/gi)].map(([, target]) => target);
    const baseDirectory = path.dirname(shimPath);
    const executable = targets
      .filter(target => /\.exe$/i.test(target))
      .map(target => path.resolve(baseDirectory, target))
      .find(target => existsSync(target));
    const cli = targets
      .filter(target => /(?:^|[\\/])cli\.js$/i.test(target))
      .map(target => path.resolve(baseDirectory, target))
      .find(target => existsSync(target));
    return executable && cli ? { executable, cli } : undefined;
  } catch {
    return undefined;
  }
}

export function defaultSpawn(command: string, args: string[], workspaceRoot: string, withStdin: boolean, extraEnv?: Record<string, string>): ChildProcess {
  const options: SpawnOptions = withStdin
    ? { cwd: workspaceRoot, detached: false, stdio: ['pipe', 'pipe', 'pipe'] }
    : { cwd: workspaceRoot, detached: true, stdio: 'ignore' };
  if (extraEnv && Object.keys(extraEnv).length) options.env = { ...process.env, ...extraEnv };
  if (!needsCmdShim(command)) return spawn(command, args, options);
  const unsafe = args.filter((arg) => cmdMeta.test(arg));
  if (unsafe.length > 0) {
    throw new Error(
      `Windows 下调用 ${command} 需经 cmd.exe，参数含换行或 & | < > ^ 会被重新解释而无法完整送达。` +
      '请把简报写入文件后用 --add-file 引用，或将 LM_SPEC_CODE_CLI / LM_SPEC_DSH_CLI 指向真实的 .exe，或为适配器注入 launch。',
    );
  }
  // 手工加引号并关闭 Node 的二次转义，实测可保留空格、引号与中文，且 stdin 正常透传。
  const executable = /\s/.test(command) ? quoteCmd(command) : command;
  const quoteArgument = (arg: string) => /\s/.test(arg) ? quoteCmd(arg) : arg;
  const inner = [executable, ...args.map(quoteArgument)].join(' ');
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + inner + '"'], {
    ...options,
    windowsVerbatimArguments: true,
  });
}

export function collectOutcome(child: ChildProcess): Promise<ProcessOutcome> {
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
  return new Promise<ProcessOutcome>((resolve) => {
    let settled = false;
    const done = (outcome: ProcessOutcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    child.once('error', (error) => done({ exitCode: 1, stdout, stderr: error.message }));
    child.once('close', (code) => done({ exitCode: code ?? 1, stdout, stderr }));
  });
}

export async function defaultCopilotLaunch(request: CopilotLaunchRequest): Promise<{ pid?: number }> {
  const codeCli = resolveWindowsCodeCli(request.command);
  const child = codeCli
    ? spawn(codeCli.executable, [codeCli.cli, ...request.args], {
      cwd: request.workspaceRoot,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    : defaultSpawn(request.command, request.args, request.workspaceRoot, false);
  let closeResult: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  child.once('close', (code, signal) => { closeResult = { code, signal }; });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (error) => reject(new Error(`无法启动 VS Code CLI：${error.message}`)));
  });
  child.unref();
  // 命令送达主进程、聊天窗口完成新建需要时间，留出间隔避免连续派发被合并进同一会话。
  await delay(800);
  // Windows 的 cmd.exe 垫片可能先成功 spawn，再因底层 CLI 参数或路径错误立即退出。
  if (closeResult && (closeResult.code !== 0 || closeResult.signal)) {
    const outcome = closeResult.signal ? `信号 ${closeResult.signal}` : `退出码 ${closeResult.code}`;
    throw new Error(`VS Code CLI 启动后异常退出（${outcome}）`);
  }
  return { pid: child.pid };
}

export async function defaultDshLaunch(request: DshLaunchRequest): Promise<LaunchHandle> {
  const child = defaultSpawn(request.command, request.args, request.workspaceRoot, true, request.env);
  const finished = collectOutcome(child);
  child.stdin?.on('error', () => { /* 宿主提前退出时由 finished 汇总结果 */ });
  child.stdin?.end(request.input ?? '');
  return { pid: child.pid, finished };
}

