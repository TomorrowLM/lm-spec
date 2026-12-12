import path from 'node:path';
import { ledgerPath } from '../../documents/design/context.js';
import { resolveDesign, output } from '../shared.js';
import { flagValue, type ParsedArgs } from '../args.js';
import { waitForFlowChange } from '../../orchestration/waiter.js';
import { createFlowSnapshot } from '../../orchestration/coordinator.js';

function boundedInteger(value: string | undefined, fallback: number, flag: string, min: number, max: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`--${flag} 必须是 ${min} 到 ${max} 之间的整数`);
  return parsed;
}

/** Wait for one meaningful ledger transition, then return the current workflow snapshot. */
export async function commandFlowWait(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'flow wait');
  const relative = await ledgerPath(context);
  const intervalMs = boundedInteger(flagValue(parsed.flags, 'interval-ms'), 1000, 'interval-ms', 25, 10_000);
  const timeoutMs = boundedInteger(flagValue(parsed.flags, 'timeout-ms'), 30_000, 'timeout-ms', 0, 30_000);
  const ledgerFile = path.resolve(root, relative);
  const waited = await waitForFlowChange({ ledgerFile, flow: context.flow, intervalMs, timeoutMs });
  const snapshot = createFlowSnapshot(waited.ledger, context.flow);
  output({
    designId: context.designId,
    flow: context.flowName,
    reason: waited.reason,
    changed: waited.changed,
    waitedMs: waited.waitedMs,
    flowStatus: snapshot.flowStatus,
    nodes: snapshot.nodes.map(node => ({ id: node.id, name: node.name, type: node.type, status: node.status, waitingOn: node.waitingOn })),
    tasks: snapshot.tasks,
    nextActions: snapshot.nextActions,
  });
}
