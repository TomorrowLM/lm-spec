import { deriveFlowView } from '../../controller/flow-state.js';
import type { DesignContext } from '../../documents/design/context.js';
import { nodeOutputPaths } from '../../nodes/outputs.js';
import { runOperation } from '../../runtime/client.js';
import { currentLedger, output, requirePosition, resolveDesign } from '../shared.js';
import type { ParsedArgs } from '../args.js';

/** Mark a non-task phase node complete after verifying every declared output. */
export async function commandNodeComplete(root: string, parsed: ParsedArgs): Promise<void> {
  const context: DesignContext = await resolveDesign(root, parsed, 'node complete');
  const nodeId = requirePosition(parsed, 0, 'node complete', '<node> [--design <slug>]');
  const definition = context.flow.nodes.find(node => node.id === nodeId);
  if (!definition) throw new Error(`流程 ${context.flowName} 中不存在节点 ${nodeId}`);
  if (!['agent', 'check'].includes(definition.type)) throw new Error(`节点 ${nodeId} 类型为 ${definition.type}，不能使用 node complete`);
  if (definition.taskExecution === true || (definition.taskSplit === true && definition.taskTarget === undefined)) throw new Error(`节点 ${nodeId} 是编码 task 节点；完成状态由所属 task 的 review 推导`);
  const outputs = nodeOutputPaths(context, definition);

  const { ledger, relative } = await currentLedger(root, context);
  const nodeView = deriveFlowView(ledger, context.flow).nodes.find(node => node.id === nodeId);
  if (nodeView?.status !== 'ready') throw new Error(`节点 ${nodeId} 当前为 ${nodeView?.status ?? 'pending'}，只有 ready 阶段可以 complete`);
  const updated = await runOperation(root, relative, { type: 'completeNode', nodeId, outputs });
  const view = deriveFlowView(updated, context.flow);
  output({ message: `阶段节点已完成：${nodeId}`, outputs, flowStatus: view.flowStatus, next: view.nextActions });
}
