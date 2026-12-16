import type { ChildProcess } from 'node:child_process';
import { collectOutcome, defaultSpawn, delay, terminateProcessTree } from '../shared/process.ts';
import type { LaunchHandle } from '../contract.ts';
import { CodexJsonlSessionHook } from './hooks/jsonl.ts';

function observeSession(child: ChildProcess): Promise<string | undefined> {
  return new Promise(resolve => {
    const hook = new CodexJsonlSessionHook();
    let settled = false;
    const finish = (value?: string) => { if (!settled) { settled = true; resolve(value); } };
    child.stdout?.on('data', chunk => { const id = hook.push(String(chunk)); if (id) finish(id); });
    child.once('close', () => finish(hook.flush()));
    child.once('error', () => finish(undefined));
  });
}

export async function launchCodex(request: { command: string; args: string[]; workspaceRoot: string; input?: string }): Promise<LaunchHandle & { sessionId: Promise<string | undefined> }> {
  const child = defaultSpawn(request.command, request.args, request.workspaceRoot, true);
  const finished = collectOutcome(child);
  const sessionId = observeSession(child);
  // `spawn()` 仅创建 ChildProcess；必须等待 spawn 事件才能确认可执行文件真正启动。
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', error => reject(new Error(`无法启动 Codex CLI：${error.message}`)));
  });
  // 捕获参数错误、CLI 启动即崩溃等情况，避免账本先被标记为 running。
  const earlyExit = await Promise.race([finished, delay(800).then(() => undefined)]);
  if (earlyExit && earlyExit.exitCode !== 0) {
    const detail = earlyExit.stderr.trim() || earlyExit.stdout.trim();
    throw new Error(`Codex CLI 启动后异常退出（退出码 ${earlyExit.exitCode}）${detail ? `：${detail}` : ''}`);
  }
  child.stdin?.on('error', () => { /* process completion is reported by finished */ });
  child.stdin?.end(request.input ?? '');
  return { pid: child.pid, finished, sessionId, terminate: () => terminateProcessTree(child) };
}
