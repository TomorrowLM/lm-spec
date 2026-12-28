import type { FlowView, NodeView } from '../controller/flow-state.js';
import type { TaskStatus, Ledger } from '../storage/ledger/types.js';
import type { AgentStatus } from '../tasks/status.js';

export type WaitReason = 'state_changed' | 'request_received' | 'actionable' | 'timeout';

export interface TaskObservation {
  id: string;
  nodeId: string;
  status: TaskStatus;
  agentStatus: AgentStatus;
  runId: string | null;
  runtimeStatus?: string;
}

export interface FlowSnapshot {
  flowStatus: FlowView['flowStatus'];
  nodes: NodeView[];
  tasks: TaskObservation[];
  nextActions: string[];
}

export interface FlowWaitResult {
  reason: WaitReason;
  changed: boolean;
  waitedMs: number;
  baselineLedger: Ledger;
  ledger: Ledger;
}
