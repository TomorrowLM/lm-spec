import type { DesignContext } from '../documents/design/context.js';
import type { Ledger } from '../storage/ledger/types.js';
import { deriveFlowView, type PendingTaskRequestView } from '../controller/flow-state.js';
import { runOperation } from '../runtime/client.js';
import { listStagedTaskRequests } from '../tasks/requests.js';

export async function deriveProjectFlowView(root: string, context: DesignContext, ledger: Ledger) {
  const pending = await listStagedTaskRequests(root, context);
  const requests: PendingTaskRequestView[] = pending.map(request => ({ id: request.id, nodeId: request.nodeId, kind: request.kind }));
  return deriveFlowView(ledger, context.flow, requests);
}

/** Synchronize ledger node statuses with the status derived from the flow and its tasks. */
export async function syncNodeStatuses(
  root: string,
  context: DesignContext,
  relativeLedger: string
): Promise<Ledger> {
  const ledger = await runOperation(root, relativeLedger, { type: 'status' });
  // 个人资源可在进行中通过 setup 补齐。已完成的节点保留执行时的记录。
  const binding = (n: Record<string, any>) => ({
    id: n.id,
    resources: n.resources,
    missingResources: n.missingResources,
    conditionValues: n.conditionValues,
    userInputs: n.userInputs,
  });
  const bindings = [];
  for (const n of ledger.nodes) {
    if (!['pending', 'ready', 'blocked', 'waiting', 'failed'].includes(n.status ?? ''))
      continue;
    const current = context.flow.nodes.find((d) => d.id === n.id);
    if (
      !current ||
      current.type !== n.type ||
      JSON.stringify(current.dependsOn ?? []) !== JSON.stringify(n.dependsOn ?? [])
    )
      throw Error('流程结构与在途需求不一致，请恢复原流程或迁移需求：' + n.id);
    if (JSON.stringify(binding(n)) !== JSON.stringify(binding(current))) bindings.push(binding(current));
  }
  const view = await deriveProjectFlowView(root, context, ledger);
  const statuses = Object.fromEntries(view.nodes.map((node) => [node.id, node.status]));
  if (
    bindings.length ||
    view.nodes.some(
      (node) => node.status !== (ledger.nodes.find((item) => item.id === node.id)?.status ?? 'pending')
    )
  ) {
    return runOperation(root, relativeLedger, {
      type: 'syncNodes',
      revision: ledger.revision,
      statuses,
      bindings,
    });
  }
  return ledger;
}
