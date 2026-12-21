import { reworkPath } from '../../documents/design/context.js';
import { taskReworkCount } from '../../tasks/state.js';
import type { Ledger, NodeResult } from '../../storage/ledger/types.js';
import { activeNode } from '../../nodes/conditions.js';
import { deriveFlowView } from '../../controller/flow-state.js';
import type { DesignContext } from '../../documents/design/context.js';
import { nodeOutputPaths } from '../../nodes/outputs.js';
import { buildNodePrompt } from '../../nodes/prompt.js';
import { runOperation } from '../../runtime/client.js';
import { currentLedger, output, requirePosition, resolveDesign, syncNodeStatuses } from '../shared.js';
import type { ParsedArgs } from '../args.js';

function submission(context: DesignContext, ledger: Ledger) {
  const files = Object.fromEntries(
    ledger.tasks
      .filter((t) => t.status === 'reviewed')
      .map((t) => [t.id, reworkPath(context, t.id, taskReworkCount(t) + 2)])
  );
  return { revision: ledger.revision, files };
}

/** Print the exact node-specific instruction card so the agent can show and reuse it in chat. */
export async function commandNodePrompt(root: string, parsed: ParsedArgs): Promise<void> {
  const context: DesignContext = await resolveDesign(root, parsed, 'node prompt');
  const nodeId = requirePosition(parsed, 0, 'node prompt', '<node> [--design <slug>]');
  const definition = context.flow.nodes.find((node) => node.id === nodeId);
  if (!definition) throw new Error(`流程 ${context.flowName} 中不存在节点 ${nodeId}`);
  const { ledger } = await currentLedger(root, context);
  const nodeView = deriveFlowView(ledger, context.flow).nodes.find((node) => node.id === nodeId);
  const expected = ['human', 'approval'].includes(definition.type) ? 'waiting' : 'ready';
  if (
    nodeView?.status !== expected &&
    !(definition.protocol === 2 && ['blocked', 'failed'].includes(nodeView?.status ?? ''))
  )
    throw new Error(
      `节点 ${nodeId} 当前为 ${nodeView?.status ?? 'pending'}；生成输入要求节点处于 ${expected} 状态`
    );
  if (definition.taskExecution === true && !nodeView?.tasks.length)
    throw new Error(`节点 ${nodeId} 尚无归属任务，等待任务拆分节点登记 task`);
  output(buildNodePrompt(context, ledger, definition));
}

/** Persist answers collected by the host's native question UI or conversational fallback. */
export async function commandNodeInput(root: string, parsed: ParsedArgs): Promise<void> {
  const context: DesignContext = await resolveDesign(root, parsed, 'node input');
  const nodeId = requirePosition(parsed, 0, 'node input', '<node> --answers-json <JSON> [--design <slug>]');
  const definition = context.flow.nodes.find((node) => node.id === nodeId);
  if (!definition) throw new Error(`流程 ${context.flowName} 中不存在节点 ${nodeId}`);
  const raw = parsed.flags['answers-json'];
  if (typeof raw !== 'string') throw new Error('node input 需要 --answers-json <JSON 对象>');
  let answers: unknown;
  try {
    answers = JSON.parse(raw);
  } catch {
    throw new Error('--answers-json 不是有效 JSON');
  }
  if (!answers || typeof answers !== 'object' || Array.isArray(answers))
    throw new Error('--answers-json 必须是 JSON 对象');
  const { relative, ledger } = await currentLedger(root, context);
  const updated = await runOperation(root, relative, {
    type: 'setNodeInputs',
    nodeId,
    submission: submission(context, ledger),
    answers: answers as Record<string, unknown>,
    definition: {
      ...(definition.userInputs !== undefined ? { userInputs: definition.userInputs } : {}),
      ...(definition.resourceSelection !== undefined ? { resourceSelection: definition.resourceSelection } : {}),
      ...(definition.prerequisites !== undefined ? { prerequisites: definition.prerequisites } : {}),
    },
  });
  const recorded = updated.nodes.find((n) => n.id === nodeId)!;
  const effective = activeNode(recorded, updated);
  output({
    status: recorded.status,
    missingResources: effective.missingResources,
    next: deriveFlowView(updated, context.flow).nextActions,
    message: `节点用户输入已保存：${nodeId}`,
    answers: updated.nodes.find((item) => item.id === nodeId)?.inputAnswers ?? {},
  });
}

/** Mark a non-task phase node complete after verifying every declared output. */
export async function commandNodeComplete(root: string, parsed: ParsedArgs): Promise<void> {
  const context: DesignContext = await resolveDesign(root, parsed, 'node complete');
  const nodeId = requirePosition(parsed, 0, 'node complete', '<node> [--design <slug>]');
  const definition = context.flow.nodes.find((node) => node.id === nodeId);
  if (!definition) throw new Error(`流程 ${context.flowName} 中不存在节点 ${nodeId}`);
  if (!['agent', 'check'].includes(definition.type))
    throw new Error(`节点 ${nodeId} 类型为 ${definition.type}，不能使用 node complete`);
  if (definition.taskExecution === true || (definition.taskSplit === true && definition.taskTarget === undefined))
    throw new Error(`节点 ${nodeId} 是编码 task 节点；完成状态由所属 task 的 review 推导`);
  const outputs = nodeOutputPaths(context, definition);

  const { ledger, relative } = await currentLedger(root, context);
  const nodeView = deriveFlowView(ledger, context.flow).nodes.find((node) => node.id === nodeId);
  if (nodeView?.status !== 'ready')
    throw new Error(`节点 ${nodeId} 当前为 ${nodeView?.status ?? 'pending'}，只有 ready 阶段可以 complete`);
  let result: NodeResult | undefined;
  const raw = parsed.flags['result-json'];
  if (raw !== undefined) {
    if (typeof raw !== 'string') throw Error('--result-json 需要 JSON 对象');
    try {
      result = JSON.parse(raw);
    } catch {
      throw Error('--result-json 不是有效 JSON');
    }
    if (!result || typeof result !== 'object' || Array.isArray(result))
      throw Error('--result-json 需要 JSON 对象');
  }
  const updated = await runOperation(root, relative, {
    type: 'completeNode',
    nodeId,
    outputs,
    result,
    submission: submission(context, ledger),
  });
  const view = deriveFlowView(updated, context.flow);
  const status = updated.nodes.find((n) => n.id === nodeId)?.status;
  output({
    message: status === 'completed' ? '阶段节点已完成：' + nodeId : '已记录节点结论：' + nodeId,
    status,
    result,
    outputs,
    flowStatus: view.flowStatus,
    next: view.nextActions,
  });
}
