import { collectOutcome, defaultSpawn, terminateProcessTree } from '../shared/process.ts';
import type { LaunchHandle } from '../contract.ts';
import type { ChildProcess } from 'node:child_process';
import { DshJsonlSessionHook } from './hooks/jsonl-session.ts';

function observeSession(child: ChildProcess): Promise<{ sessionId?: string; workspaceRoot?: string }> {
  return new Promise(resolve => {
    const hook = new DshJsonlSessionHook();
    let settled = false;
    const finish = (value?: { sessionId: string; workspaceRoot?: string }) => {
      if (settled) return;
      settled = true;
      resolve(value ?? {});
    };
    child.stdout?.on('data', chunk => {
      const value = hook.push(String(chunk));
      if (value) finish(value);
      else if (/"type"\s*:\s*"error"/.test(String(chunk))) finish();
    });
    child.once('close', () => finish(hook.flush()));
    child.once('error', () => finish());
  });
}

export function resolveDshCommand(configured?: string): string {
  return (configured || process.env.LM_SPEC_DSH_CLI || 'dsh').trim();
}

export async function launchDsh(request: { command: string; args: string[]; input: string; workspaceRoot: string; env?: Record<string, string> }): Promise<LaunchHandle> {
  const child = defaultSpawn(request.command, request.args, request.workspaceRoot, true, request.env);
  const finished = collectOutcome(child);
  const sessionInfo = observeSession(child);
  child.stdin?.on('error', () => { /* process completion is reported by finished */ });
  child.stdin?.end(request.input);
  return {
    pid: child.pid,
    finished,
    sessionId: sessionInfo.then(info => info.sessionId),
    sessionWorkspaceRoot: sessionInfo.then(info => info.workspaceRoot),
    terminate: () => terminateProcessTree(child),
  };
}
