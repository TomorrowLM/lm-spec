import type { HostKind } from '../adapters/contract.js';
import { createAdapter, detectHost } from '../adapters/index.js';
import type { AdapterOptions, DispatchRequest } from '../adapters/contract.js';
import { runOperation } from '../runtime/client.js';
import type { Task } from '../storage/ledger/types.js';

export interface DispatchAgentDefaults { project?: string }

/** Resolve the executor for a task, keeping the VS Code host hint distinct from Copilot identity. */
export function selectDispatchAgent(task: Task, explicitAgent: string | undefined, host: HostKind, defaults: DispatchAgentDefaults = {}): string | undefined {
  const configured = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const hostExecutor = host === 'dsh' || host === 'codex' ? host : undefined;
  const taskExecutor = task.execution?.agent === 'auto' ? undefined : configured(task.execution?.agent);
  const legacyExecutor = task.execution ? undefined : configured(task.executor);
  return configured(explicitAgent) ?? taskExecutor ?? hostExecutor ?? legacyExecutor
    ?? configured(defaults.project);
}

export type AgentStartResult =
  | { status: 'started'; sessionRef: { kind: string; sessionId?: string; workspaceRoot?: string; launchedAt: string; host: HostKind }; awaitingProgress?: boolean }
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
  const sessionRef = { kind: launch.session?.kind ?? input.kind, sessionId: launch.session?.id,
    workspaceRoot: launch.session?.workspaceRoot ?? input.request.workspaceRoot,
    launchedAt: new Date().toISOString(), host: detectHost().host };
  if (input.kind === 'copilot' && input.runId) {
    await runOperation(input.root, input.ledgerPath, { type: 'attachStartingSession', taskId: input.taskId, runId: input.runId, sessionRef });
    return { status: 'started', sessionRef, awaitingProgress: true };
  }
  await runOperation(input.root, input.ledgerPath, { type: 'markRunning', taskId: input.taskId, runId: input.runId, sessionRef });
  return { status: 'started', sessionRef };
}
