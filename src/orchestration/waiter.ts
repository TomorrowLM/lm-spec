import { readLedger } from '../storage/ledger/index.js';
import type { Ledger } from '../storage/ledger/types.js';
import type { FlowDefinition } from '../project/config/index.js';
import { flowStateSignature, hasActionableWork, hasInFlightTasks } from './coordinator.js';
import type { FlowWaitResult } from './types.js';

/**
 * Poll the single project ledger until the workflow changes meaningfully.
 * A timeout is optional for callers that need a bounded wait.
 */
export async function waitForFlowChange(input: {
  ledgerFile: string;
  flow: FlowDefinition;
  intervalMs: number;
  timeoutMs?: number;
  hasPendingRequests?: () => Promise<boolean>;
}): Promise<FlowWaitResult> {
  const startedAt = Date.now();
  let current = await readLedger(input.ledgerFile);
  const baselineLedger = current;
  if (await input.hasPendingRequests?.()) {
    return { reason: 'request_received', changed: false, waitedMs: 0, baselineLedger, ledger: current };
  }
  // A blocked sibling can make the whole flow actionable while parallel tasks still run.
  // In that case the caller must keep observing the ledger instead of returning immediately.
  if (hasActionableWork(current, input.flow) && !hasInFlightTasks(current)) {
    return { reason: 'actionable', changed: false, waitedMs: 0, baselineLedger, ledger: current };
  }
  const baseline = flowStateSignature(current, input.flow);
  const deadline = input.timeoutMs === undefined ? Number.POSITIVE_INFINITY : startedAt + input.timeoutMs;

  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, Math.min(input.intervalMs, Math.max(1, deadline - Date.now()))));
    if (await input.hasPendingRequests?.()) {
      current = await readLedger(input.ledgerFile);
      return { reason: 'request_received', changed: false, waitedMs: Date.now() - startedAt, baselineLedger, ledger: current };
    }
    current = await readLedger(input.ledgerFile);
    if (flowStateSignature(current, input.flow) !== baseline) {
      return { reason: 'state_changed', changed: true, waitedMs: Date.now() - startedAt, baselineLedger, ledger: current };
    }
  }
  return { reason: 'timeout', changed: false, waitedMs: Date.now() - startedAt, baselineLedger, ledger: current };
}
