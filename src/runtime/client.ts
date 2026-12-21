import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { packageRoot, projectPath } from '../project/config/common.js';
import { endpointListening, requestRuntime, runtimeEndpoint, type RuntimeOperation } from './index.js';
import { readLedger } from '../storage/ledger/index.js';
import type { Ledger } from '../storage/ledger/types.js';
import { emitLifecycle, hasLifecycleListeners } from '../hooks/registry.js';
import type { LifecycleEvent } from '../hooks/lifecycle.js';

const SERVER_ENTRY = path.join(packageRoot, 'dist', 'runtime', 'server.js');

async function reachable(root: string): Promise<boolean> {
  return endpointListening(await runtimeEndpoint(root), 500);
}

async function spawnRuntime(root: string): Promise<void> {
  const child = spawn(process.execPath, [SERVER_ENTRY, root], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
  for (let attempt = 0; attempt < 40; attempt++) {
    await delay(100);
    if (await reachable(root)) return;
  }
  throw new Error(`运行进程未能就绪：${await runtimeEndpoint(root)}\n可执行 lm-spec runtime 前台启动以查看错误输出。`);
}

/** 按需启动工作区运行进程；已存在时直接复用，不重复启动。 */
export async function ensureRuntime(root: string): Promise<void> {
  if (await reachable(root)) return;
  await spawnRuntime(root);
}

export async function runOperation(root: string, ledgerRelativePath: string, operation: RuntimeOperation): Promise<Ledger> {
  await ensureRuntime(root);
  if (operation.type === 'stop') return requestRuntime(root, ledgerRelativePath, operation);
  const before = hasLifecycleListeners() && operation.type !== 'initialize'
    ? await readPreviousLedger(root, ledgerRelativePath)
    : undefined;
  const ledger = await requestRuntime(root, ledgerRelativePath, operation);
  if (hasLifecycleListeners()) {
    for (const event of lifecycleEvents(operation, ledger, before)) {
      const failures = await emitLifecycle(event);
      for (const failure of failures) console.warn(`lm-spec lifecycle hook failed (${event.type}):`, failure.error);
    }
  }
  return ledger;
}

async function readPreviousLedger(root: string, relativePath: string): Promise<Ledger | undefined> {
  try { return await readLedger(await projectPath(root, relativePath)); }
  catch { return undefined; }
}

function flowIsComplete(ledger: Ledger | undefined): boolean {
  return Boolean(ledger?.nodes.length && ledger.nodes.every(node => ['completed', 'reviewed', 'confirmed'].includes(node.status ?? 'pending')));
}

function lifecycleEvents(operation: RuntimeOperation, ledger: Ledger, before?: Ledger): LifecycleEvent[] {
  if (operation.type === 'status' || operation.type === 'stop') return [];
  const base = { designId: ledger.designId, flow: ledger.flow, occurredAt: new Date().toISOString(), ledgerRevision: ledger.revision };
  const events: LifecycleEvent[] = [];
  if (operation.type === 'initialize') events.push({ ...base, type: 'flow.started' });
  if (operation.type === 'addTask') events.push({ ...base, type: 'task.created', nodeId: operation.task.nodeId, taskId: operation.task.id });
  if (operation.type === 'markRunning' || operation.type === 'progress') {
    const task = ledger.tasks.find(item => item.id === operation.taskId);
    const previousTask = before?.tasks.find(item => item.id === operation.taskId);
    const run = operation.runId
      ? task?.runtimes?.find(item => item.id === operation.runId)
      : task?.runtimes?.at(-1);
    const previousRun = run?.id
      ? previousTask?.runtimes?.find(item => item.id === run.id)
      : previousTask?.runtimes?.at(-1);
    const previousStatus = previousRun?.status ?? (!previousTask?.runtimes?.length && previousTask?.status === 'running' ? 'running' : undefined);
    const currentStatus = run?.status ?? (!task?.runtimes?.length && task?.status === 'running' ? 'running' : undefined);
    const becameRunning = previousStatus !== 'running' && currentStatus === 'running';
    if (task && becameRunning) {
      events.push({ ...base, type: 'task.dispatched', nodeId: task.nodeId, taskId: task.id,
        ...(run?.id || operation.runId ? { runId: run?.id ?? operation.runId } : {}),
        mode: task.execution?.mode ?? (operation.type === 'markRunning' && operation.sessionRef.kind === 'manual' ? 'inline' : 'subagent'),
        ...(currentAgent(task) ? { agent: currentAgent(task) } : {}) });
      if (operation.type === 'markRunning' && run?.reworkId && run.reworkId === task.currentRework) {
        events.push({ ...base, type: 'task.rework.started', nodeId: task.nodeId, taskId: task.id,
          ...(run.id ? { runId: run.id } : {}), reworkId: run.reworkId });
      }
    }
  }
  if (operation.type === 'submit') {
    const task = ledger.tasks.find(item => item.id === operation.taskId);
    if (task) events.push({ ...base, type: 'task.submitted', nodeId: task.nodeId, taskId: task.id,
      ...(operation.runId ? { runId: operation.runId } : {}), status: operation.verdict.status });
  }
  if (operation.type === 'review') {
    const task = ledger.tasks.find(item => item.id === operation.taskId);
    if (task) events.push({ ...base, type: 'task.reviewed', nodeId: task.nodeId, taskId: task.id,
      ...(task.runtimes?.at(-1)?.id ? { runId: task.runtimes.at(-1)!.id } : {}),
      decision: operation.passed ? 'reviewed' : 'rework_requested', ...(task.currentRework ? { reworkId: task.currentRework } : {}) });
  }
  if (operation.type === 'rework') {
    const task = ledger.tasks.find(item => item.id === operation.taskId);
    if (task) events.push({ ...base, type: 'task.rework.started', nodeId: task.nodeId, taskId: task.id,
      ...(task.runtimes?.at(-1)?.id ? { runId: task.runtimes.at(-1)!.id } : {}), ...(task.currentRework ? { reworkId: task.currentRework } : {}) });
  }
  if (operation.type === 'completeNode' && ledger.nodes.some(n=>n.id===operation.nodeId && n.status==='completed')) events.push({ ...base, type: 'node.completed', nodeId: operation.nodeId, outputs: operation.outputs });
  if (operation.type === 'docApplied') events.push({ ...base, type: 'node.completed', nodeId: operation.nodeId, outputs: operation.targets });
  if (operation.type === 'syncNodes') {
    for (const [nodeId, status] of Object.entries(operation.statuses)) {
      const oldStatus = before?.nodes.find(node => node.id === nodeId)?.status;
      if (status === 'ready' && oldStatus !== 'ready') events.push({ ...base, type: 'node.ready', nodeId });
    }
  }
  if (!flowIsComplete(before) && flowIsComplete(ledger)) events.push({ ...base, type: 'flow.completed' });
  return events;
}

function currentAgent(task: Ledger['tasks'][number]): string | undefined {
  const runtime = task.runtimes?.at(-1)?.agent;
  if (runtime) return runtime;
  const kind = task.runtimes?.at(-1)?.sessionRef?.kind ?? task.sessionRef?.kind;
  return kind === 'dsh-headless' || kind === 'dsh-subagent' ? 'dsh' : kind === 'codex-exec' ? 'codex' : kind === 'copilot-chat' ? 'copilot' : undefined;
}
