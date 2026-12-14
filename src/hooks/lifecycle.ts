/** Common lifecycle events emitted after the runtime has persisted a ledger change. Host-specific hooks live under adapters/<host>/hooks/. */
export interface LifecycleEventBase {
  designId: string;
  flow: string;
  occurredAt: string;
  ledgerRevision: number;
}

export type LifecycleEvent =
  | (LifecycleEventBase & { type: 'flow.started' })
  | (LifecycleEventBase & { type: 'flow.completed' })
  | (LifecycleEventBase & { type: 'node.ready'; nodeId: string })
  | (LifecycleEventBase & { type: 'node.completed'; nodeId: string; outputs: string[] })
  | (LifecycleEventBase & { type: 'task.created'; nodeId: string; taskId: string })
  | (LifecycleEventBase & { type: 'task.dispatched'; nodeId: string; taskId: string; runId?: string; mode: 'inline' | 'subagent'; agent?: string })
  | (LifecycleEventBase & { type: 'task.submitted'; nodeId: string; taskId: string; runId?: string; status: 'succeeded' | 'blocked' | 'failed' })
  | (LifecycleEventBase & { type: 'task.reviewed'; nodeId: string; taskId: string; runId?: string; decision: 'reviewed' | 'rework_requested'; reworkId?: string })
  | (LifecycleEventBase & { type: 'task.rework.started'; nodeId: string; taskId: string; runId?: string; reworkId?: string });

export type LifecycleListener = (event: LifecycleEvent) => void | Promise<void>;
export interface LifecycleHookFailure { event: LifecycleEvent; error: unknown; }
