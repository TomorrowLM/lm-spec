import type { HostKind } from '../adapters/types.js';
import { createAdapter, detectHost } from '../adapters/index.js';
import type { AdapterOptions, DispatchRequest } from '../adapters/types.js';
import { runOperation } from '../runtime/client.js';
import type { Task } from '../storage/ledger/types.js';

/** Resolve the executor selected for an agent task using the existing precedence. */
export function selectDispatchAgent(task: Task, explicitAgent: string | undefined, host: HostKind): string | undefined {
  const hostExecutor = host === 'dsh' ? 'dsh' : undefined;
  return explicitAgent ?? (task.execution?.agent && task.execution.agent !== 'auto' ? task.execution.agent : undefined)
    ?? hostExecutor ?? (task.execution ? undefined : task.executor);
}

export type AgentStartResult =
  | { status: 'started'; sessionRef: { kind: string; sessionId?: string; launchedAt: string; host: HostKind } }
  | { status: 'blocked'; reason: string; startError: boolean };

/** Start an agent node and record only the session that was actually started. */
export async function startAgentTask(input: {
  root: string;
  ledgerPath: string;
  taskId: string;
  runId?: string;
  kind: string;
  options: () => AdapterOptions;
  request: DispatchRequest;
}): Promise<AgentStartResult> {
  let adapter: ReturnType<typeof createAdapter>;
  try { adapter = createAdapter(input.kind, input.options()); }
  catch (error: any) {
    await runOperation(input.root, input.ledgerPath, { type: 'block', taskId: input.taskId, reason: `适配器不可用：${error.message}` });
    throw error;
  }
  let launch: Awaited<ReturnType<typeof adapter.start>>;
  try { launch = await adapter.start(input.request); }
  catch (error: any) {
    const reason = `启动失败：${error instanceof Error ? error.message : String(error)}`;
    await runOperation(input.root, input.ledgerPath, { type: 'block', taskId: input.taskId, reason });
    return { status: 'blocked', reason, startError: true };
  }
  if (launch.status !== 'started') {
    const reason = launch.reason ?? '宿主返回未启动';
    await runOperation(input.root, input.ledgerPath, { type: 'block', taskId: input.taskId, reason });
    return { status: 'blocked', reason, startError: false };
  }
  const sessionRef = { kind: launch.session?.kind ?? input.kind, sessionId: launch.session?.id, launchedAt: new Date().toISOString(), host: detectHost().host };
  await runOperation(input.root, input.ledgerPath, { type: 'markRunning', taskId: input.taskId, runId: input.runId, sessionRef });
  return { status: 'started', sessionRef };
}
