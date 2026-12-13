import type { SessionRef, Task } from '../storage/ledger/types.js';

/** Return the most recent recorded run for a task. */
export function currentRun(task: Task) {
  return task.runtimes?.at(-1);
}

/** Read the task session, preferring the latest run and retaining ledger fallback behavior. */
export function taskSession(task: Task): SessionRef | undefined {
  if (task.status === 'pending') return undefined;
  const latestRun = currentRun(task);
  if (!latestRun) return task.sessionRef;
  if (latestRun.sessionRef) return latestRun.sessionRef;
  if (!latestRun.reworkId) return undefined;
  return task.runtimes?.slice(0, -1).reverse().find(item => item.sessionRef)?.sessionRef ?? task.sessionRef;
}

/** Count reworks from the canonical list, falling back to the legacy counter when needed. */
export function taskReworkCount(task: Task): number {
  return task.reworks?.length ?? task.reworkCount ?? 0;
}

export function taskAttempt(task: Task): number {
  return task.attempt ?? (taskReworkCount(task) + (task.status === 'rework_requested' ? 0 : 1));
}
