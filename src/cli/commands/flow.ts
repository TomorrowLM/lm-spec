import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { ledgerPath, loadProjectContext } from '../../documents/design/context.js';
import { projectPath } from '../../project/config/index.js';
import { resolveDesign, output } from '../shared.js';
import { flagValue, hasFlag, type ParsedArgs } from '../args.js';
import { waitForFlowChange } from '../../orchestration/waiter.js';
import { createFlowSnapshot } from '../../orchestration/coordinator.js';
import { registerActiveTaskProject, unregisterActiveTaskProject } from '../../resources/active-task-projects.js';
import { listStagedTaskRequests } from '../../tasks/requests.js';

function boundedInteger(value: string | undefined, fallback: number, flag: string, min: number, max: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`--${flag} 必须是 ${min} 到 ${max} 之间的整数`);
  return parsed;
}

function optionalTimeout(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('--timeout-ms 必须是非负安全整数');
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Wait for one meaningful ledger transition, then return the current workflow snapshot. */
export async function commandFlowWait(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'flow wait');
  const relative = await ledgerPath(context);
  const intervalMs = boundedInteger(flagValue(parsed.flags, 'interval-ms'), 1000, 'interval-ms', 25, 10_000);
  const timeoutMs = optionalTimeout(flagValue(parsed.flags, 'timeout-ms'));
  const ledgerFile = path.resolve(root, relative);
  const waited = await waitForFlowChange({
    ledgerFile,
    flow: context.flow,
    intervalMs,
    timeoutMs,
    hasPendingRequests: async () => (await listStagedTaskRequests(root, context)).length > 0,
  });
  const requests = waited.reason === 'request_received' ? await listStagedTaskRequests(root, context) : [];
  const pendingViews = requests.map(request => ({ id: request.id, nodeId: request.nodeId, kind: request.kind }));
  const snapshot = createFlowSnapshot(waited.ledger, context.flow, pendingViews);
  const before = createFlowSnapshot(waited.baselineLedger, context.flow, pendingViews);
  const full = hasFlag(parsed.flags, 'full');
  const nodeView = (node: typeof snapshot.nodes[number]) => ({ id: node.id, name: node.name, type: node.type, status: node.status, waitingOn: node.waitingOn, ...(node.runId ? { runId: node.runId } : {}), ...(node.report ? { report: node.report } : {}) });
  const taskView = (task: typeof snapshot.tasks[number]) => ({ id: task.id, nodeId: task.nodeId, status: task.status, agentStatus: task.agentStatus, runId: task.runId, runtimeStatus: task.runtimeStatus ?? null });
  const beforeNodes = new Map(before.nodes.map(node => [node.id, JSON.stringify(nodeView(node))]));
  const beforeTasks = new Map(before.tasks.map(task => [task.id, JSON.stringify(taskView(task))]));
  const nextActionsChanged = JSON.stringify(before.nextActions) !== JSON.stringify(snapshot.nextActions);
  const activeStatuses = new Set(['ready', 'waiting', 'blocked', 'failed', 'running']);
  const nodes = full
    ? snapshot.nodes.map(nodeView)
    : waited.reason === 'actionable'
      ? snapshot.nodes.filter(node => activeStatuses.has(node.status)).map(nodeView)
      : snapshot.nodes.filter(node => beforeNodes.get(node.id) !== JSON.stringify(nodeView(node))).map(nodeView);
  const tasks = full
    ? snapshot.tasks.map(taskView)
    : waited.reason === 'actionable'
      ? snapshot.tasks.filter(task => task.status !== 'reviewed').map(taskView)
      : snapshot.tasks.filter(task => beforeTasks.get(task.id) !== JSON.stringify(taskView(task))).map(taskView);
  output({
    designId: context.designId,
    flow: context.flowName,
    reason: waited.reason,
    changed: waited.changed,
    waitedMs: waited.waitedMs,
    snapshot: full ? 'full' : waited.reason === 'actionable' ? 'actionable' : 'delta',
    revision: waited.ledger.revision,
    flowStatus: snapshot.flowStatus,
    nodes,
    tasks,
    ...(waited.reason === 'request_received' ? { requests } : {}),
    nextActionsChanged,
    ...(full || waited.reason === 'actionable' || waited.reason === 'request_received' || nextActionsChanged ? { nextActions: snapshot.nextActions } : {}),
  });
}

/** List every task that still needs execution, reconciliation, or main-agent review. */
export async function commandFlowActiveTasks(root: string): Promise<void> {
  const project = await loadProjectContext(root);
  const designsRoot = await projectPath(root, project.designsDir);
  const ledgerName = String(project.config.output.design.ledger ?? 'tasks.json');
  let designEntries;
  try {
    designEntries = await readdir(designsRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      await unregisterActiveTaskProject(root);
      output({ activeTasks: [], checkedDesigns: 0 });
      return;
    }
    throw error;
  }

  const activeTasks: {
    designId: string;
    taskId: string;
    title: string;
    status: string;
    dispatch: string | null;
    runId: string | null;
  }[] = [];
  let checkedDesigns = 0;
  for (const entry of designEntries) {
    if (!entry.isDirectory()) continue;
    const ledgerRef = path.posix.join(project.designsDir, entry.name, ledgerName);
    const ledgerFile = await projectPath(root, ledgerRef);
    try {
      await stat(ledgerFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const document: unknown = JSON.parse(await readFile(ledgerFile, 'utf8'));
    if (!isRecord(document) || !Array.isArray(document.tasks)) {
      throw new Error(`需求账本结构无效：${ledgerFile}`);
    }
    checkedDesigns++;
    const designId = typeof document.designId === 'string' ? document.designId : entry.name;
    for (const rawTask of document.tasks) {
      if (!isRecord(rawTask)) throw new Error(`需求账本任务结构无效：${ledgerFile}`);
      const taskStatus = typeof rawTask.status === 'string' ? rawTask.status : 'unknown';
      const dispatch = typeof rawTask.dispatch === 'string' ? rawTask.dispatch : null;
      if (taskStatus === 'reviewed' && dispatch !== 'intent') continue;
      const runtimes = Array.isArray(rawTask.runtimes) ? rawTask.runtimes : [];
      const lastRuntime = runtimes[runtimes.length - 1];
      activeTasks.push({
        designId,
        taskId: typeof rawTask.id === 'string' ? rawTask.id : 'unknown-task',
        title: typeof rawTask.title === 'string' ? rawTask.title : '',
        status: taskStatus,
        dispatch,
        runId: isRecord(lastRuntime) && typeof lastRuntime.id === 'string' ? lastRuntime.id : null,
      });
    }
  }
  activeTasks.sort((left, right) => left.designId.localeCompare(right.designId) || left.taskId.localeCompare(right.taskId));
  if (activeTasks.length) await registerActiveTaskProject(root);
  else await unregisterActiveTaskProject(root);
  output({ activeTasks, checkedDesigns });
}
