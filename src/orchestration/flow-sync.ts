import type { DesignContext } from '../documents/design/context.js';
import type { Ledger } from '../storage/ledger/types.js';
import { deriveFlowView } from '../controller/flow-state.js';
import { runOperation } from '../runtime/client.js';

/** Synchronize ledger node statuses with the status derived from the flow and its tasks. */
export async function syncNodeStatuses(root: string, context: DesignContext, relativeLedger: string): Promise<Ledger> {
  const ledger = await runOperation(root, relativeLedger, { type: 'status' });
  const view = deriveFlowView(ledger, context.flow);
  const statuses = Object.fromEntries(view.nodes.map(node => [node.id, node.status]));
  if (view.nodes.some(node => node.status !== (ledger.nodes.find(item => item.id === node.id)?.status ?? 'pending'))) {
    return runOperation(root, relativeLedger, { type: 'syncNodes', statuses });
  }
  return ledger;
}
