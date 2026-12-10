import type { DesignContext } from '../documents/design/context.js';
import { deriveFlowView } from '../controller/flow-state.js';
import { runOperation } from '../runtime/client.js';

/** Record human decisions for the selected approval nodes. */
export async function decideApproval(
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
      return { message: `确认不通过：${node.name ?? node.id}`, rollbackHint: node.onReject ? `按流程声明回退到 ${node.onReject}；旧结论需由主 Agent 重新核对` : '流程未声明 onReject，由主 Agent 决定回退范围', ledger };
    }
  }
  return { message: `已确认：${names.join('、')}`, next: deriveFlowView(ledger!, context.flow).nextActions };
}
