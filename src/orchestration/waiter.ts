import { readLedger } from '../storage/ledger/index.js';
import type { Ledger } from '../storage/ledger/types.js';
import type { FlowDefinition } from '../project/config/index.js';
import { flowStateSignature, hasActionableWork } from './coordinator.js';
import type { FlowWaitResult } from './types.js';

/**
 * Poll the single project ledger until the workflow changes meaningfully or the
 * bounded wait expires. The caller can invoke it again after a timeout.
 */
export async function waitForFlowChange(input: {
  ledgerFile: string;
  flow: FlowDefinition;
  intervalMs: number;
  timeoutMs: number;
}): Promise<FlowWaitResult> {
  const startedAt = Date.now();
  let current = await readLedger(input.ledgerFile);
  if (hasActionableWork(current, input.flow)) return { reason: 'actionable', changed: false, waitedMs: 0, ledger: current };
  const baseline = flowStateSignature(current, input.flow);
  const deadline = startedAt + input.timeoutMs;

  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, Math.min(input.intervalMs, Math.max(1, deadline - Date.now()))));
    current = await readLedger(input.ledgerFile);
    if (flowStateSignature(current, input.flow) !== baseline) {
      return { reason: 'state_changed', changed: true, waitedMs: Date.now() - startedAt, ledger: current };
    }
  }
  return { reason: 'timeout', changed: false, waitedMs: Date.now() - startedAt, ledger: current };
}
