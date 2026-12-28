import { currentRun } from '../tasks/state.js';
import { deriveFlowView, type PendingTaskRequestView } from '../controller/flow-state.js';
import type { FlowDefinition } from '../project/config/index.js';
import type { Ledger } from '../storage/ledger/types.js';
import { taskStatusView } from '../tasks/status.js';
import type { FlowSnapshot } from './types.js';

/** Compose the one authoritative ledger into a main-agent-facing workflow snapshot. */
export function createFlowSnapshot(ledger: Ledger, flow: FlowDefinition, pendingRequests: PendingTaskRequestView[] = []): FlowSnapshot {
  const view = deriveFlowView(ledger, flow, pendingRequests);
  return {
    flowStatus: view.flowStatus,
    nodes: view.nodes,
    tasks: ledger.tasks.map(task => ({
      id: task.id,
      nodeId: task.nodeId,
      status: task.status,
      agentStatus: taskStatusView(task).status,
      runId: currentRun(task)?.id ?? null,
      runtimeStatus: currentRun(task)?.status,
    })),
    nextActions: view.nextActions,
  };
}

/** Fingerprint decision-relevant state, excluding timestamps and progress text. */
export function flowStateSignature(ledger: Ledger, flow: FlowDefinition, pendingRequests: PendingTaskRequestView[] = []): string {
  const snapshot = createFlowSnapshot(ledger, flow, pendingRequests);
  return JSON.stringify({
    flowStatus: snapshot.flowStatus,
    nodes: snapshot.nodes.map(node => [node.id, node.status, node.report ?? null]),
    tasks: snapshot.tasks.map(task => [task.id, task.nodeId, task.status, task.agentStatus, task.runId, task.runtimeStatus ?? null]),
    nextActions: snapshot.nextActions,
  });
}

/** Return immediately when the main agent has actionable work in the current state. */
export function hasActionableWork(ledger: Ledger, flow: FlowDefinition): boolean {
  const snapshot = createFlowSnapshot(ledger, flow);
  return snapshot.nextActions.length > 0 || snapshot.flowStatus !== 'running';
}

/** A running task or an unconfirmed dispatch must finish before the parent waits or stops. */
export function hasInFlightTasks(ledger: Ledger): boolean {
  return ledger.tasks.some(task => task.status === 'running' || task.dispatch === 'intent'
    || (task.status === 'rework_requested' && ['starting', 'running'].includes(currentRun(task)?.status ?? '')))
    || ledger.nodes.some(node => node.type === 'code-check' && node.status === 'running' && !node.report);
}
