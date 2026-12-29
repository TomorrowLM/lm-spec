import { currentRun } from './state.js';
import type { Task, TaskActivity } from '../storage/ledger/types.ts';

export const DEFAULT_ACTIVITY_STALE_MS = 120_000;

export type AgentStatus = 'running' | 'completed' | 'failed' | 'blocked' | 'unknown';

export interface TaskStatusView {
  status: AgentStatus;
  activity?: TaskActivity;
  staleAfterMs: number;
}

/**
 * Convert task ledger and its latest host/agent report into an observation.
 * An outstanding tool call is never expired by the agent heartbeat timeout.
 */
export function taskStatusView(task: Task, now = Date.now(), staleAfterMs = DEFAULT_ACTIVITY_STALE_MS): TaskStatusView {
  if (task.status === 'completed' || task.status === 'reviewed') return { status: 'completed', staleAfterMs };
  if (task.status === 'failed') return { status: 'failed', staleAfterMs };
  if (task.status === 'blocked') return { status: 'blocked', staleAfterMs };
  const run = currentRun(task);
  if (run?.status === 'failed') return { status: 'failed', staleAfterMs, ...(run.activity ? { activity: run.activity } : {}) };
  const activity = run?.activity ?? task.activity;
  if (task.status !== 'running' || run?.status === 'starting' || !activity) return { status: 'unknown', staleAfterMs, ...(activity ? { activity } : {}) };
  if (activity.source === 'host' && activity.hostStatus && activity.hostStatus !== 'running') {
    return { status: activity.hostStatus, activity, staleAfterMs };
  }
  if (activity.state === 'tool-running') return { status: 'running', activity, staleAfterMs };
  const updatedAt = Date.parse(activity.updatedAt);
  if (!Number.isFinite(updatedAt) || now - updatedAt > staleAfterMs || updatedAt > now + 30_000) {
    return { status: 'unknown', activity, staleAfterMs };
  }
  return { status: 'running', activity, staleAfterMs };
}
