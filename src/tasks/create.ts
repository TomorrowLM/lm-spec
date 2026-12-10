import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { projectPath, validName, type PlainObject } from '../project/config/index.js';
import { ledgerPath, taskResultPath, type DesignContext } from '../documents/design/context.js';
import { deriveFlowView } from '../controller/flow-state.js';
import { syncNodeStatuses } from '../controller/sync.js';
import { readLedger } from '../storage/ledger/index.js';
import type { Ledger } from '../storage/ledger/types.js';
import { runOperation } from '../runtime/client.js';
import { nextTaskId } from './id.js';
import { taskBrief } from './brief.js';

export interface PreparedTaskNode { node: PlainObject; ledger: Ledger; ledgerPath: string }
export interface TaskCreationInput {
  nodeId: string; title: string; id?: string; dependsOn: string[]; resources: string[];
  writeScope: string[]; agent: string; manual: boolean; parallel: boolean;
}

/** Ensure the selected flow node is ready before accepting a new task. */
export async function prepareTaskNode(root: string, context: DesignContext, nodeId: string): Promise<PreparedTaskNode> {
  const node = context.flow.nodes.find(item => item.id === nodeId);
  if (!node) throw new Error(`流程 ${context.flowName} 中不存在节点 ${nodeId}`);
  if (!['agent', 'check'].includes(node.type)) throw new Error(`节点 ${nodeId} 类型为 ${node.type}，不能派发任务：approval 用 confirm，doc 用 feature preview / apply`);
  const relative = await ledgerPath(context);
  await syncNodeStatuses(root, context, relative);
  const ledger = await readLedger(await projectPath(root, relative));
  const nodeView = deriveFlowView(ledger, context.flow).nodes.find(item => item.id === nodeId);
  if (!nodeView || !['ready', 'running'].includes(nodeView.status)) throw new Error(`节点 ${nodeId} 当前为 ${nodeView?.status ?? 'pending'}，前置未满足，不能建任务`);
  return { node, ledger, ledgerPath: relative };
}

/** Create the editable task brief and register the task in the ledger. */
export async function createTask(root: string, context: DesignContext, prepared: PreparedTaskNode, input: TaskCreationInput): Promise<{ message: string; taskFile: string; resultFile: string; ledgerRevision: number }> {
  const taskId = input.id ?? nextTaskId(prepared.ledger);
  validName(taskId, '任务 ID');
  const resultFile = taskResultPath(context, taskId, 1);
  const taskFile = path.posix.join(context.designRef, context.config.output.design.tasksDir ?? 'tasks', `${taskId}.md`);
  const taskAbsolute = await projectPath(root, taskFile);
  await mkdir(path.dirname(taskAbsolute), { recursive: true });
  const taskDraft = { id: taskId, title: input.title, resultFile, attempt: 1, execution: {} };
  await writeFile(taskAbsolute, await taskBrief(context, prepared.node, taskDraft, prepared.ledger.title), { encoding: 'utf8', flag: 'wx' });
  const created = await runOperation(root, prepared.ledgerPath, {
    type: 'addTask',
    task: {
      id: taskId, nodeId: input.nodeId, title: input.title, dependsOn: input.dependsOn,
      resultFile, resources: input.resources, writeScope: input.writeScope, task: taskFile,
      execution: { mode: input.manual ? 'inline' : 'subagent', agent: input.agent, parallel: input.parallel },
    },
  });
  return { message: `任务已登记：${taskId}`, taskFile, resultFile, ledgerRevision: created.revision };
}
