import type { FlowNode, Ledger, NodeResult } from '../../storage/ledger/types.js';
import { activeNode } from '../../nodes/shared/conditions.js';
import type { DesignContext } from '../../documents/design/context.js';
import { nodeOutputPaths } from '../../nodes/shared/outputs.js';
import { buildNodePrompt } from '../../prompts/node-input.js';
import { runOperation } from '../../runtime/client.js';
import { currentLedger, output, requirePosition, resolveDesign, syncNodeStatuses } from '../shared.js';
import { deriveProjectFlowView } from '../../orchestration/flow-sync.js';
import { hasFlag, type ParsedArgs } from '../args.js';
import { createAdapter, detectHost } from '../../adapters/index.js';

function submission(context: DesignContext, ledger: Ledger) {
  return { revision: ledger.revision, files: {} };
}

/** Return the complete internal node context and any user-facing presentation override. */
export async function commandNodePrompt(root: string, parsed: ParsedArgs): Promise<void> {
  const context: DesignContext = await resolveDesign(root, parsed, 'node prompt');
  const { ledger } = await currentLedger(root, context);
  const view = await deriveProjectFlowView(root, context, ledger);
  let nodeId: string;
  if (hasFlag(parsed.flags, 'next')) {
    if (parsed.positional.length) throw new Error('node prompt --next 不接受节点名称；请去掉节点参数');
    const candidates = view.nodes.filter(node => node.status === 'ready' || node.status === 'waiting');
    if (candidates.length !== 1) {
      const ids = candidates.map(node => node.id);
      throw new Error(ids.length
        ? `当前有多个可处理节点：${ids.join('、')}；请指定 lm-spec node prompt <节点>`
        : '当前没有可生成输入卡的 ready 或 waiting 节点');
    }
    nodeId = candidates[0].id;
  } else nodeId = requirePosition(parsed, 0, 'node prompt', '<node> [--design <slug>]');
  const definition = context.flow.nodes.find((node) => node.id === nodeId);
  if (!definition) throw new Error(`流程 ${context.flowName} 中不存在节点 ${nodeId}`);
  const nodeView = view.nodes.find((node) => node.id === nodeId);
  const expected = definition.type === 'human' ? 'waiting' : 'ready';
  if (
    nodeView?.status !== expected &&
    !['blocked', 'failed'].includes(nodeView?.status ?? '')
  )
    throw new Error(
      `节点 ${nodeId} 当前为 ${nodeView?.status ?? 'pending'}；生成输入要求节点处于 ${expected} 状态`
    );
  if (definition.taskExecution === true && !nodeView?.tasks.length)
    throw new Error(`节点 ${nodeId} 尚无归属任务，等待任务拆分节点登记 task`);
  const detected = detectHost();
  const adapterKind = detected.host === 'vscode-agent' ? 'copilot' : detected.host === 'unknown' ? undefined : detected.host;
  const interactionCapability = adapterKind ? createAdapter(adapterKind).userInteraction : undefined;
  output(buildNodePrompt(context, ledger, definition, interactionCapability));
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
  });
  const recorded = updated.nodes.find((n) => n.id === nodeId)!;
  const effective = activeNode(recorded, updated);
  const updatedView = await deriveProjectFlowView(root, context, updated);
  const previousView = await deriveProjectFlowView(root, context, ledger);
  const nextActionsChanged = JSON.stringify(previousView.nextActions) !== JSON.stringify(updatedView.nextActions);
  const full = hasFlag(parsed.flags, 'full');
  let promptNodeId: string | undefined;
  let promptCandidates: string[] | undefined;
  if (hasFlag(parsed.flags, 'prompt')) {
    const current = updatedView.nodes.find((node) => node.id === nodeId);
    if (current && ['ready', 'waiting'].includes(current.status)) {
      promptNodeId = nodeId;
    } else {
      const candidates = updatedView.nodes.filter((node) => node.id !== nodeId && ['ready', 'waiting'].includes(node.status));
      if (candidates.length === 1) promptNodeId = candidates[0].id;
      else promptCandidates = candidates.map((node) => node.id);
    }
  }
  const promptDefinition = promptNodeId ? context.flow.nodes.find((node) => node.id === promptNodeId) : undefined;
  const promptLedgerNode = promptDefinition ? activeNode(promptDefinition, updated) : undefined;
  output({
    status: recorded.status,
    missingResources: effective.missingResources,
    flowStatus: updatedView.flowStatus,
    answerKeys: Object.keys(recorded.inputAnswers ?? {}),
    nextActionsChanged,
    ...(full || nextActionsChanged ? { next: updatedView.nextActions } : {}),
    message: `节点用户输入已保存：${nodeId}`,
    ...(full ? { answers: recorded.inputAnswers ?? {} } : {}),
    ...(hasFlag(parsed.flags, 'prompt') ? {
      ...(promptDefinition && promptLedgerNode ? {
        promptNode: promptNodeId,
        prompt: buildNodePrompt(context, updated, promptLedgerNode),
      } : { promptCandidates }),
    } : {}),
  });
}

/** Mark a non-task phase node complete after verifying every declared output. */
export async function commandNodeComplete(root: string, parsed: ParsedArgs): Promise<void> {
  const context: DesignContext = await resolveDesign(root, parsed, 'node complete');
  const nodeId = requirePosition(parsed, 0, 'node complete', '<node> [--design <slug>]');
  const definition = context.flow.nodes.find((node) => node.id === nodeId);
  if (!definition) throw new Error(`流程 ${context.flowName} 中不存在节点 ${nodeId}`);
  if (definition.type !== 'agent')
    throw new Error(`节点 ${nodeId} 类型为 ${definition.type}，不能使用 node complete`);
  if (definition.taskExecution === true || (definition.taskSplit === true && definition.taskTarget === undefined))
    throw new Error(`节点 ${nodeId} 是编码 task 节点；完成状态由所属 task 的 review 推导`);
  const outputs = nodeOutputPaths(context, definition);

  const { ledger, relative } = await currentLedger(root, context);
  const nodeView = (await deriveProjectFlowView(root, context, ledger)).nodes.find((node) => node.id === nodeId);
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
  const view = await deriveProjectFlowView(root, context, updated);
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
