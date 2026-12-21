import type { DesignContext } from '../documents/design/context.js';
import { ledgerPath } from '../documents/design/context.js';
import { syncNodeStatuses } from '../orchestration/flow-sync.js';
import { nodeOutputPaths } from './outputs.js';
import { runOperation } from '../runtime/client.js';

/** Record an applied document against each ready document node. */
export async function advanceDocumentNodes(root: string, context: DesignContext, target: string, advanced: string[]): Promise<void> {
  const relative = await ledgerPath(context);
  const ledger = await syncNodeStatuses(root, context, relative);
  const pending = ledger.nodes.filter(node => (node.type === 'doc'||node.action==='guide.sync') && node.status === 'ready');
  for (const node of pending) {
    const declaration = context.flow.nodes.find(item => item.id === node.id);
    if (!declaration) continue;
    const expected = nodeOutputPaths(context, declaration)
      .map(item => item.replace(/\\/g, '/'));
    if (!expected.includes(target.replace(/\\/g, '/'))) continue;
    await runOperation(root, relative, { type: 'docApplied', nodeId: node.id, targets: [target] });
    advanced.push(node.id);
  }
}
