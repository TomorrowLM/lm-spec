import type { DesignContext } from '../documents/design/context.js';
import { deriveProjectFlowView } from '../orchestration/flow-sync.js';
import { runOperation } from '../runtime/client.js';

/** Record decisions for selected human nodes. */
export async function recordHumanDecisions(
  root: string,
  context: DesignContext,
  relativeLedger: string,
  wanted: string[],
  approved: boolean,
  note: string,
  actor?: string,
): Promise<Record<string, unknown>> {
  if (!approved && wanted.length > 1) throw new Error('reject 一次只能拒绝一个确认点，请分别执行');
  let ledger;
  const names: string[] = [];
  for (const item of wanted) {
    const node = context.flow.nodes.find(candidate => candidate.id === item || candidate.name === item);
    if (!node) throw new Error(`流程 ${context.flowName} 中不存在节点：${item}`);
    ledger = await runOperation(root, relativeLedger, { type: 'confirm', nodeId: node.id, approved, note, actor });
    names.push(node.name ?? node.id);
    if (!approved) {
      return { message: `确认不通过：${node.name ?? node.id}；由主 Agent 按当前流程决定下一步`, ledger };
    }
  }
  return { message: `已确认：${names.join('、')}`, next: (await deriveProjectFlowView(root, context, ledger!)).nextActions };
}
