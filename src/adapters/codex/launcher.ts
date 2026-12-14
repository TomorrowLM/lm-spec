import type { ChildProcess } from 'node:child_process';
import { collectOutcome, defaultSpawn, terminateProcessTree } from '../shared/process.ts';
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
  child.stdin?.on('error', () => { /* process completion is reported by finished */ });
  child.stdin?.end(request.input ?? '');
  return { pid: child.pid, finished, sessionId, terminate: () => terminateProcessTree(child) };
}
