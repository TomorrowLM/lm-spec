import { assertNodeInputsComplete } from '../nodes/shared/inputs.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { projectPath, validName, type PlainObject } from '../project/config/index.js';
import { ledgerPath, taskResultPath, type DesignContext } from '../documents/design/context.js';
import { deriveFlowView } from '../controller/flow-state.js';
import { syncNodeStatuses } from '../orchestration/flow-sync.js';
import { readLedger } from '../storage/ledger/index.js';
import type { Ledger } from '../storage/ledger/types.js';
import { runOperation } from '../runtime/client.js';
import { nextTaskId } from './id.js';
import { taskBrief } from './brief.js';

export interface PreparedTaskNode { node: PlainObject; planner: PlainObject; ledger: Ledger; ledgerPath: string }
export interface TaskCreationInput {
  nodeId: string; title: string; id?: string; dependsOn: string[]; resources: string[];
  writeScope: string[]; agent: string; manual: boolean; mode?: 'inline' | 'subagent'; parallel: boolean; bugIds?: string[];
}

/** Ensure the selected flow node is ready before accepting a new task. */
export async function prepareTaskNode(root: string, context: DesignContext, nodeId: string): Promise<PreparedTaskNode> {
  const node = context.flow.nodes.find(item => item.id === nodeId);
  if (!node) throw new Error(`流程 ${context.flowName} 中不存在节点 ${nodeId}`);
  if (node.type !== 'agent') throw new Error(`节点 ${nodeId} 类型为 ${node.type}，不能登记任务：任务只能归属于 agent 节点`);
  if (node.taskSplit !== true) throw new Error(`节点 ${nodeId} 未声明 taskSplit: true；只有任务拆分节点可以登记 task`);
  const target = typeof node.taskTarget === 'string' ? context.flow.nodes.find(item => item.id === node.taskTarget) : node;
  if (!target || target.type !== 'agent' || (target.taskExecution !== true && target.taskSplit !== true)) throw new Error(`节点 ${nodeId} 的任务执行目标无效`);
  const relative = await ledgerPath(context);
  await syncNodeStatuses(root, context, relative);
  const ledger = await readLedger(await projectPath(root, relative));
  const nodeView = deriveFlowView(ledger, context.flow).nodes.find(item => item.id === nodeId);
  if (!nodeView || !['ready', 'running'].includes(nodeView.status)) throw new Error(`节点 ${nodeId} 当前为 ${nodeView?.status ?? 'pending'}，前置未满足，不能建任务`);
  if (node.taskTarget) assertNodeInputsComplete(ledger,nodeId);
  return { node: target, planner: node, ledger, ledgerPath: relative };
}

/** Create the editable task brief and register the task in the ledger. */
export async function createTask(root: string, context: DesignContext, prepared: PreparedTaskNode, input: TaskCreationInput): Promise<{ message: string; taskFile: string; resultFile: string; ledgerRevision: number }> {
  if (prepared.planner.executionModeRequired === true && !input.mode) throw new Error(`节点 ${prepared.planner.id} 必须显式使用 --mode inline|subagent 选择执行方式`);
  const bugIds = input.bugIds ?? [];
  if (new Set(bugIds).size !== bugIds.length) throw new Error('--bugs 中不能重复指定 Bug ID');
  for (const bugId of bugIds) {
    const bug = prepared.ledger.bugs?.find(item => item.id === bugId);
    if (!bug) throw new Error(`Bug 不存在：${bugId}`);
    if (bug.status !== 'confirmed') throw new Error(`Bug ${bugId} 尚未确认，不能登记修复任务`);
  }
  const taskId = input.id ?? nextTaskId(prepared.ledger);
  validName(taskId, '任务 ID');
  const resultFile = taskResultPath(context, taskId, 1);
  const taskFile = path.posix.join(context.designRef, context.config.output.design.tasksDir ?? 'tasks', `${taskId}.md`);
  const taskAbsolute = await projectPath(root, taskFile);
  await mkdir(path.dirname(taskAbsolute), { recursive: true });
  const taskDraft = { id: taskId, title: input.title, bugIds, resultFile, attempt: 1, execution: {} };
  await writeFile(taskAbsolute, await taskBrief(context, { ...prepared.node, prerequisites: {}, resourceInstructions: [] }, taskDraft, prepared.ledger.title), { encoding: 'utf8', flag: 'wx' });
  const created = await runOperation(root, prepared.ledgerPath, {
    type: 'addTask',
    task: {
      id: taskId, nodeId: prepared.node.id, title: input.title, dependsOn: input.dependsOn,
      resultFile, resources: input.resources, writeScope: input.writeScope, task: taskFile,
      execution: {
        mode: input.mode ?? (input.manual ? 'inline' : 'subagent'), agent: input.agent, parallel: input.parallel,
        ...(!input.mode && !input.manual && (prepared.node.lifecycle as any)?.tasks?.execution?.selection === 'per-task' ? { source: 'node-default' as const } : {}),
      },
    }, bugIds,
  });
  return { message: `任务已登记：${taskId}`, taskFile, resultFile, ledgerRevision: created.revision };
}
